// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { PlatformAuth } from "../../services/central-gateway/dist/platform-auth.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
// Exercise the gateway HTTP dispatch and real platform state without listening.
const auth = new PlatformAuth(join(mkdtempSync(join(tmpdir(), "yz-grants-")), "state.json"));
const password = randomBytes(32).toString("hex");
const admin = await auth.createUser("admin", password, "admin");
const other = await auth.createUser("other", password, "admin");
const member = await auth.createUser("member", password);
const bearer = (id) => "Bearer mapped:" + "b".repeat(32) + ":" + id;
async function call(path, input = {}, controller = true, header = bearer(admin.id)) {
  let response;
  const request = Object.assign(Readable.from([JSON.stringify(input)]), {
    url: "/auth/" + path,
    headers: { ...(header === null ? {} : {authorization: header}), "content-type": "application/json" },
    method: "POST",
    socket: { remoteAddress: "127.0.0.1" },
  });
  await auth.http(
    request,
    {
      setHeader() {},
      writeHead() {},
      end(raw) {
        response = JSON.parse(raw);
      },
    },
    controller,
  );
  return response;
}
try {
  assert.equal((await call("admin/login", { username: "admin", password }, false)).ok, false);
  assert.equal((await call("admin/users", {}, false)).ok, false);
  assert.equal((await call("admin/users", {}, true, bearer(member.id))).error, "MAPPING_DISABLED");
  assert.equal((await call("admin/users")).data.users.length, 3);
  assert.equal((await call("admin/user/create", { username: "forbidden", password })).ok, false);
  const input = { requestId: "create1", username: "newuser" };
  const created = await call("admin/user/create-pairing", input);
  assert.equal(created.data.loginMode, "pairing-only");
  assert.deepEqual(await call("admin/user/create-pairing", input), created);
  const pair = await call("admin/pair-code", { requestId: "pair", userId: member.id });
  const device = await call("device/pair", { code: pair.data.code, name: "test" }, false, "");
  assert.ok(device.data.deviceToken);
  const read = (controller, header, body = {}) => call("admin/inventory", body, controller, header);
  assert.equal((await read(false, null)).ok, false);
  assert.equal((await read(true, bearer(admin.id))).ok, false);
  assert.equal((await read(false, "Bearer " + device.data.deviceToken)).ok, false);
  assert.equal((await read(true, null, { userId: admin.id })).ok, false);
  const listing = (await read(true, null)).data;
  assert.equal(listing.users.length, 4);
  assert.equal(listing.devices[0].id, device.data.deviceId);
  assert.deepEqual(Object.keys(listing.devices[0]).sort(), ["authMode","createdAt","id","lastSeenAt","name","online","revoked","userId"]);
  assert.deepEqual(Object.keys(listing.users[0]).sort(), ["disabled","id","loginMode","role","username"]);
  assert.equal((await call("admin/pair-code", {requestId:"no-admin",userId:member.id}, true, null)).ok, false);
  const revoke = { deviceId: device.data.deviceId, requestId: "revoke" };
  assert.equal((await call("device/revoke", revoke, false)).ok, false);
  assert.equal((await call("device/revoke", revoke)).data.revoked, true);
  assert.throws(() => auth.bearer("Bearer " + device.data.deviceToken), /DEVICE_REVOKED/);
  const pending = await call("admin/pair-code", { requestId: "pair2", userId: member.id });
  assert.equal(
    (await call("admin/user/disable", { userId: admin.id, requestId: "disable" }, true, bearer(other.id)))
      .data.disabled,
    true,
  );
  assert.equal((await call("admin/users")).error, "MAPPING_DISABLED");
  assert.throws(() => auth.pairDeviceToken(pending.data.code, "test"), /INVALID_PAIR_CODE/);
  console.log(
    "PASS managed grants, public denial, request deduplication, pairing, revoke and disabled administrator",
  );
} finally {
  auth.close();
}
