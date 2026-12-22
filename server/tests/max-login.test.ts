import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  decodeMaxPacket,
  encodeMaxPacket,
  MaxLogin,
  maxCode,
  maxPhone,
  maxProfileFromLogin,
} from '../core/max-login.js';

test('MAX packet codec handles compressed payloads and 64-bit IDs', () => {
  const frame = Buffer.from([
    10, 1, 0x12, 0x34, 0, 19, 1, 0, 0, 18, 0xf0, 1, 0x81, 0xa2, 0x69, 0x64, 0xc7, 9, 1, 0xcf, 0, 0x20, 0, 0, 0, 0, 0, 1,
  ]);
  const packet = decodeMaxPacket(frame);
  assert.equal(packet.sequence, 0x1234);
  assert.equal(packet.payload.id, 9007199254740993n);
  assert.throws(() => decodeMaxPacket(frame.subarray(0, -1)));
  assert.equal(maxPhone('+7 (999) 123-45-67'), '+79991234567');
  assert.equal(maxCode(' 123456 '), '123456');
  assert.throws(() => maxPhone('79991234567'));
  assert.throws(() => maxCode('123x'));
  assert.deepEqual(
    maxProfileFromLogin(
      { tokenAttrs: { LOGIN: { token: 'A'.repeat(150) } } },
      { profile: { contact: { id: 9007199254740993n } } },
    ),
    { token: 'A'.repeat(150), viewer_id: '9007199254740993' },
  );
  assert.equal(
    maxProfileFromLogin(
      { tokenAttrs: { LOGIN: { token: 'A'.repeat(150) } } },
      { tokenAttrs: { LOGIN: { token: 'B'.repeat(150) } }, profile: { contact: { id: 1 } } },
    ).token,
    'B'.repeat(150),
  );
});

test('MAX phone and code flow stores only the resulting session data', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const login = new MaxLogin(`ws://127.0.0.1:${address.port}`);
  t.after(() => login.close());
  const requests: number[] = [];
  server.on('connection', (socket, request) => {
    assert.equal(request.headers.origin, 'https://web.max.ru');
    socket.on('message', (raw) => {
      const packet = decodeMaxPacket(Buffer.from(raw as Buffer));
      requests.push(packet.opcode);
      let payload: Record<string, unknown> = {};
      let command = 1;
      if (packet.opcode === 17) {
        assert.equal(packet.payload.phone, '+79991234567');
        payload = { token: 'temporary-sms-token' };
      } else if (packet.opcode === 18) {
        if (packet.payload.verifyCode === '0000') command = 3;
        else payload = { tokenAttrs: { LOGIN: { token: 'T'.repeat(150) } } };
      } else if (packet.opcode === 19) {
        assert.equal(packet.payload.token, 'T'.repeat(150));
        payload = { profile: { contact: { id: 123456789 } } };
      }
      const response = encodeMaxPacket(packet.sequence, packet.opcode, payload);
      response[1] = command;
      socket.send(response);
    });
  });
  const started = await login.start('owner', 'account', '+7 (999) 123-45-67');
  assert.equal(started.phone, '+79991234567');
  assert.equal(started.stage, 'code');
  assert.ok(!JSON.stringify(started).includes('temporary-sms-token'));
  await assert.rejects(login.confirm('owner', 'account', started.attempt, '0000'), /Неверный/);
  const profile = await login.confirm('owner', 'account', started.attempt, '1234');
  assert.deepEqual(profile, { token: 'T'.repeat(150), viewer_id: '123456789' });
  assert.deepEqual(requests, [6, 17, 18, 18, 19]);
  await assert.rejects(login.confirm('owner', 'account', started.attempt, '1234'), /истёк/);
});

test('MAX rejects SMS and says CAPTCHA is required', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const login = new MaxLogin(`ws://127.0.0.1:${address.port}`);
  t.after(() => login.close());
  const requests: number[] = [];
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const packet = decodeMaxPacket(Buffer.from(raw as Buffer));
      requests.push(packet.opcode);
      const response = encodeMaxPacket(packet.sequence, packet.opcode, {});
      response[1] = packet.opcode === 17 ? 3 : 1;
      socket.send(response);
    });
  });
  const started = await login.start('owner', 'account', '+79991234567');
  assert.deepEqual(started, { stage: 'captcha_required', phone: '+79991234567' });
  assert.deepEqual(requests, [6, 17]);
});

test('MAX logout resumes only the saved session and requires an explicit matching acknowledgement', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new MaxLogin(`ws://127.0.0.1:${address.port}`);
  const profile = { token: 'A'.repeat(150), viewer_id: '123' };
  const requests: number[] = [];
  let mode = 'ok';
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { sequence, opcode, payload } = decodeMaxPacket(Buffer.from(raw as Buffer));
      requests.push(opcode);
      if (opcode === 19) assert.equal(payload.token, profile.token);
      if (opcode === 20) {
        assert.deepEqual(payload, {});
        if (mode === 'disconnect') return socket.close();
      }
      const reply = encodeMaxPacket(
        sequence,
        opcode === 20 && mode === 'wrong' ? 19 : opcode,
        opcode === 19 ? { profile: { contact: { id: 123 } }, tokenAttrs: { LOGIN: { token: 'B'.repeat(150) } } } : {},
      );
      reply[1] = opcode === 20 && mode === 'reject' ? 3 : 1;
      socket.send(reply);
    });
  });
  const rotate = (updated: { token: string }) => assert.equal(updated.token, 'B'.repeat(150));
  await client.logout(profile, rotate);
  assert.deepEqual(requests.splice(0), [6, 19, 20]);
  await assert.rejects(client.logout({ ...profile, viewer_id: '999' }, rotate));
  assert.deepEqual(requests.splice(0), [6, 19]);
  for (mode of ['wrong', 'reject', 'disconnect']) {
    await assert.rejects(client.logout(profile, rotate));
    assert.deepEqual(requests.splice(0), [6, 19, 20]);
  }
});
