// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { errorLabel, pageUrl, readSession } from '../../apps/desktop/src/browser-client.ts';

const local='http://127.0.0.1:8078/';
for(const suffix of ['?code=fixture', '#code=fixture', '#/redirect?c%6fde=fixture', '#access_token=fixture',
  '#/redirect?session-id=fixture', '?signature=fixture', '?api-key=fixture']) {
  assert.throws(()=>pageUrl(local+suffix),/MANUAL_LOGIN/);
}
assert.throws(()=>pageUrl('https://user:example@fixture.invalid/'),/MANUAL_LOGIN/);
for(const invalid of ['file:///test.html','javascript:void(0)','data:text/html,empty']) {
  assert.throws(()=>pageUrl(invalid),/HTTP_URL/);
}
for(const suffix of ['?page=2', '#section', '#/search?query=a', 'home']) {
  assert.equal(pageUrl(local+suffix),local+suffix);
}
const session={sessionId:'s1',generation:1,profile:'test',browser:'fixture',paused:false,visible:false};
assert.deepEqual(readSession(session),session);
assert.throws(()=>readSession({...session,generation:null}),/INVALID_RESULT/);
assert.match(errorLabel(Error('BROWSER_STALE_PAGE'),false),/页面/);
assert.match(errorLabel(Error('BROWSER_STALE_PAGE'),true),/page/);
assert(!errorLabel('message body',false).includes('message body'));
console.log('PASS browser client URL checks, response validation and safe errors');
