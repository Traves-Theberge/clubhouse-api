import test from 'node:test';
import assert from 'node:assert/strict';
import { compileContract, describeTools, loadSpecification } from '../src/contract.js';
import type { HttpMethod, OpenApiOperation } from '../src/contract.js';

const specification = await loadSpecification();
const operations = compileContract(specification);

// These are offline schema fixtures, never identifiers/settings authorized for live use.
const room = {
  privacy_level: 'offline-privacy-setting',
  is_chat_enabled: false,
  is_replay_enabled: false,
  is_public_room: false,
  is_social_mode: false,
  is_private: true,
  user_ids: ['offline-user'],
  topic_ids: ['offline-topic'],
};
const conversation = {
  privacy_level: 'offline-privacy-setting', is_private: true, user_ids: ['offline-user'],
};

function accepts(id: string, input: unknown) {
  const compiled = operations.get(id);
  assert.ok(compiled);
  const { validate } = compiled;
  assert.equal(validate(input), true, `${id}: ${JSON.stringify(validate.errors)}`);
}

function rejects(id: string, input: unknown) {
  const compiled = operations.get(id);
  assert.ok(compiled);
  const { validate } = compiled;
  assert.equal(validate(input), false, `${id} accepted ${JSON.stringify(input)}`);
}

function editOperation(id: string, change: (operation: OpenApiOperation) => void) {
  const copy = structuredClone(specification);
  const compiled = operations.get(id);
  assert.ok(compiled);
  const { path, method } = compiled;
  const operation = copy.paths[path][method.toLowerCase() as HttpMethod];
  assert.ok(operation);
  change(operation);
  return copy;
}

test('[exclusive-selectors] profile and house resolve exactly one identity', () => {
  for (const [id, selectors, flags] of [
    ['get_profile', [{ username: 'offline-user' }, { user_id: 'offline-user-id' }], {}],
    ['house', [{ social_club_slug: 'offline-house' }, { social_club_id: 'offline-house-id' }], { is_for_social_club_open: true }],
  ] as [string, Record<string, unknown>[], Record<string, unknown>][]) {
    for (const selector of selectors) accepts(id, { ...flags, ...selector });
    rejects(id, flags);
    rejects(id, { ...flags, ...selectors[0], ...selectors[1] });
    for (const selector of selectors) {
      const field = Object.keys(selector)[0];
      rejects(id, { ...flags, [field]: null });
      rejects(id, { ...flags, [field]: {} });
    }
  }
});

test('[community-selectors] message lookup requires a selector but permits both recovered selectors', () => {
  accepts('house_messages', { social_club_id: 'offline-house-id' });
  accepts('house_messages', { social_club_slug: 'offline-house' });
  accepts('house_messages', { social_club_id: 'offline-house-id', social_club_slug: 'offline-house' });
  rejects('house_messages', {});
  rejects('house_messages', { social_club_id: null, social_club_slug: 'offline-house' });
});

test('[paired-hand-flags] raising and lowering are complementary explicit booleans', () => {
  for (const raise of [true, false]) {
    accepts('raise_hand', { channel: 'offline-room', raise_hands: raise, unraise_hands: !raise });
    rejects('raise_hand', { channel: 'offline-room', raise_hands: raise, unraise_hands: raise });
  }
  rejects('raise_hand', { channel: 'offline-room', raise_hands: true });
  rejects('raise_hand', { channel: 'offline-room', unraise_hands: true });
  rejects('raise_hand', { channel: 'offline-room', raise_hands: 'true', unraise_hands: false });
});

test('[closed-inputs] account, identity, and creation reject credentials and unknown fields', () => {
  for (const [id, input] of [['me', {}], ['get_profile', { user_id: 'offline-user' }], ['create_channel', room]] as [string, Record<string, unknown>][]) {
    accepts(id, input);
    for (const field of ['cookie', 'authorization', 'csrf_token', 'password', 'session_id', 'unrecognized_option']) {
      rejects(id, { ...input, [field]: 'offline-value-never-transmitted' });
    }
    rejects(id, null);
    rejects(id, []);
  }
});

test('[credential-schema] credentials cannot enter an exposed nested input schema', () => {
  for (const name of ['access_token', 'phone_number', 'verification_code', 'api_key']) {
    const changed = editOperation('create_conversation', (operation) => {
      operation.requestBody!.content!['application/json'].schema!.properties!.extra = {
        type: 'array', items: {
          type: 'object', additionalProperties: false, properties: { [name]: { type: 'string' } },
        },
      };
    });
    assert.throws(() => compileContract(changed));
  }
});

test('[identifier-representation] IDs retain opaque strings and exact safe integers without coercion', () => {
  const precise = '0009007199254740993123456789';
  for (const value of ['offline:opaque/id', precise, 'offline:opaque:'.repeat(512), 0, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    const input = { user_id: value };
    const before = structuredClone(input);
    accepts('get_profile', input);
    assert.deepEqual(input, before);
  }
  for (const value of [1.25, Number.MAX_SAFE_INTEGER + 1, -Number.MAX_SAFE_INTEGER - 1, true, null, [], {}]) {
    rejects('get_profile', { user_id: value });
  }
  const participants = { ...conversation, user_ids: [precise, Number.MAX_SAFE_INTEGER, 'offline:opaque/id'] };
  accepts('create_conversation', participants);
  assert.deepEqual(participants.user_ids, [precise, Number.MAX_SAFE_INTEGER, 'offline:opaque/id']);
  for (const value of [1.25, Number.MAX_SAFE_INTEGER + 1, -Number.MAX_SAFE_INTEGER - 1]) {
    rejects('create_conversation', { ...conversation, user_ids: [value] });
  }
});

test('[opaque-resource-ids] string-form thread IDs cannot be numeric substitutions', () => {
  for (const value of ['0009007199254740993123456789', 'offline:opaque/id']) {
    accepts('house_message_thread', { social_club_id: 'offline-house', message_id_str: value });
  }
  for (const value of [12, null, false]) {
    rejects('house_message_thread', { social_club_id: 'offline-house', message_id_str: value });
  }
});

test('[explicit-privacy] creation cannot omit privacy, recording, participation, or target settings', () => {
  accepts('create_conversation', { ...conversation, privacy_level: 'FRIENDS_OF_FRIENDS', social_club_id: null });
  rejects('create_conversation', { ...conversation, social_club_id: false });
  for (const [id, input, fields] of [
    ['create_conversation', conversation, ['privacy_level', 'is_private', 'user_ids']],
    ['create_channel', room, ['privacy_level', 'is_chat_enabled', 'is_replay_enabled', 'is_public_room', 'is_social_mode', 'is_private', 'user_ids', 'topic_ids']],
  ] as [string, Record<string, unknown>, string[]][]) {
    accepts(id, input);
    for (const field of fields) {
      const omitted = { ...input };
      delete omitted[field];
      rejects(id, omitted);
      rejects(id, { ...input, [field]: null });
    }
    rejects(id, { ...input, is_private: 'false' });
    rejects(id, { ...input, user_ids: 'offline-user' });
    rejects(id, { ...input, user_ids: [null] });
  }
});

test('[community-open-flag] community opening requires the explicit recovered true flag', () => {
  accepts('house', { social_club_id: 'offline-house', is_for_social_club_open: true });
  for (const value of [false, 'true', 1, null]) {
    rejects('house', { social_club_id: 'offline-house', is_for_social_club_open: value });
  }
  rejects('house', { social_club_id: 'offline-house' });
});

test('[get-query] actual discovery and chat query inputs reject invented pagination and coercion', () => {
  accepts('get_edge_stories', {});
  const cursor = { next_cursor: 'offline:cursor/0009007199254740993123456789' };
  const before = structuredClone(cursor);
  accepts('get_edge_stories', cursor);
  assert.deepEqual(cursor, before);
  for (const value of [0, false, null]) rejects('get_edge_stories', { next_cursor: value });
  accepts('get_channel_messages', { channel: 'offline-room' });
  rejects('get_channel_messages', {});
  rejects('get_channel_messages', { channel: 12 });
  for (const [id, input] of [['get_edge_stories', {}], ['get_channel_messages', { channel: 'offline-room' }]] as [string, Record<string, unknown>][]) {
    for (const field of ['limit', 'page', 'include_read']) rejects(id, { ...input, [field]: 1 });
  }
});

test('[replay-path-inputs] excluded replay and highlight GET schemas require every opaque path argument', () => {
  for (const [id, input] of [
    ['get_replay_channel', { replay_channel_id: 'offline-replay' }],
    ['get_replay_channel_chunk', { replay_channel_id: 'offline-replay', chunk_id: 'offline-chunk' }],
    ['get_highlight', { highlight_id: 'offline-highlight' }],
  ] as [string, Record<string, unknown>][]) {
    accepts(id, input);
    for (const field of Object.keys(input)) {
      const omitted = { ...input };
      delete omitted[field];
      rejects(id, omitted);
      rejects(id, { ...input, [field]: 12 });
    }
    rejects(id, { ...input, limit: 1 });
  }
});

test('[guest-post-path-inputs] excluded guest POST schemas validate required opaque arguments without exposing guest operations', () => {
  const visible = new Set(describeTools(operations, true).map(({ name }) => name));
  for (const [id, fields] of [
    ['one_tap_join_channel_empty', []],
    ['one_tap_join_channel_single', ['guest_arg_1']],
    ['one_tap_join_channel_pair', ['guest_arg_1', 'guest_arg_2']],
    ['one_tap_join_channel', ['guest_arg_1', 'guest_arg_2', 'guest_arg_3']],
    ['one_tap_active_ping', ['guest_arg_1', 'guest_arg_2', 'guest_arg_3', 'guest_arg_4']],
    ['one_tap_leave_channel', ['guest_arg_1', 'guest_arg_2', 'guest_arg_3', 'guest_arg_4']],
  ] as [string, string[]][]) {
    const input = Object.fromEntries(fields.map((name) => [name, `offline:${name}:0009007199254740993123456789`]));
    const before = structuredClone(input);
    accepts(id, input);
    assert.deepEqual(input, before);
    for (const field of fields) {
      const omitted = { ...input };
      delete omitted[field];
      rejects(id, omitted);
      for (const value of [12, false, null]) rejects(id, { ...input, [field]: value });
    }
    rejects(id, { ...input, unrecognized_option: 'offline-value' });
    assert.equal(visible.has(id), false, `${id} remains outside AI tool policy`);
  }
});

test('[tool-isolation] authentication, non-JSON, guest, replay, telemetry, and payment routes remain hidden even with writes', () => {
  const enabled = new Set(describeTools(operations, true).map(({ name }) => name));
  for (const id of [
    'start_phone_number_auth', 'complete_phone_number_auth', 'resend_phone_number_auth',
    'add_async_conversation_segment', 'join_social_club_from_invite', 'rsvp_social_club_event_from_invite',
    'join_beta_invite', 'join_web_listener_channel', 'one_tap_join_channel', 'add_web_guest_segment',
    'get_replay_channel', 'get_replay_channel_chunk', 'get_highlight',
    'analytics_log', 'record_action_trails', 'one_tap_web_record_action_trails',
    'setup_talk_payment', 'save_talk_payment_method', 'start_talk_web_call',
  ]) assert.equal(enabled.has(id), false, `${id} must not be an AI tool`);
  const readOnly = new Set(describeTools(operations).map(({ name }) => name));
  for (const id of ['follow', 'delete_conversation', 'become_speaker', 'create_channel', 'active_ping']) {
    assert.equal(readOnly.has(id), false, `${id} changes state`);
    assert.equal(enabled.has(id), true, `${id} requires explicit write opt-in`);
  }
  for (const id of ['start_phone_number_auth', 'complete_phone_number_auth']) {
    assert.throws(() => compileContract(editOperation(id, (operation) => { operation['x-ai'].expose = true; })));
  }
  for (const id of ['add_async_conversation_segment', 'analytics_log']) {
    assert.throws(() => compileContract(editOperation(id, (operation) => { operation['x-ai'].expose = true; })));
  }
});

test('[safe-destinations] compiled contracts reject origin escapes, normalized traversal, URL delimiters, and server overrides', () => {
  for (const path of [
    'https://attacker.invalid/me', '//attacker.invalid/me',
    '/web_api/me?target=other', '/web_api/me#fragment', '/web_api\\me',
    '/web_api/../me', '/web_api/./me', '/web_api/%2e%2e/me', '/web_api/%2E/me',
    '/web_api/.%2e/me', '/web_api/%2e./me', '/web_api/%2fme', '/web_api/%5Cme',
    '/web_api/ me', '/web_api/\u0000me', '/web_api/\nme',
  ]) {
    const changed = structuredClone(specification);
    changed.paths[path] = changed.paths['/web_api/me'];
    delete changed.paths['/web_api/me'];
    assert.throws(() => compileContract(changed));
  }
  const foreign = structuredClone(specification);
  foreign.servers = [{ url: 'https://attacker.invalid' }];
  assert.throws(() => compileContract(foreign));
  const pathOverride = structuredClone(specification);
  pathOverride.paths['/web_api/me'].servers = [{ url: 'https://attacker.invalid' }];
  assert.throws(() => compileContract(pathOverride));
  assert.throws(() => compileContract(editOperation('me', (operation) => {
    operation.servers = [{ url: 'https://attacker.invalid' }];
  })));
});
