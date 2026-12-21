// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Operator-only live acceptance, deliberately outside verify:v1.
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {compare,preflight,probe,profile} from '../../tests/support/v1-device-proof.mjs';

const [mode='check',...args]=process.argv.slice(2);
try{
  if(mode==='compare'&&args.length===4){
    const rows=await Promise.all(args.map(async file=>JSON.parse(await readFile(file,'utf8'))));
    console.log(JSON.stringify({...compare(rows),scope:'operator-supplied evidence',physicalHostsAttested:false}));
  }else if(['check','run'].includes(mode)&&!args.length){
    const missing=['HARNESS_GATEWAY_URL','QA_CA_FILE','QA_PAIR_CODE_FILE','QA_RUN_ID','QA_SLOT','QA_MODEL']
      .filter(key=>!process.env[key]);
    if(missing.length){
      console.error(JSON.stringify({ok:false,reason:'QA_CONFIG_REQUIRED',missing,connected:false}));
      process.exitCode=1;
    }else await execute();
  }else throw Error('QA_EXPECT_CHECK_RUN_OR_COMPARE');
  async function execute(){
    const options=profile(process.env);
    const authority=await preflight(options);
    if(mode==='check'){
      console.log(JSON.stringify({ready:true,connected:false,modelRequested:false}));
    }else{
      // Never emit the pairing secret, raw messages or native diagnostics.
      const code=(await readFile(options.pairPath,'utf8')).trim();
      const {root,report}=await probe(options,code,authority);
      const file=join(root,'result.json');
      await writeFile(file,JSON.stringify({...report,scope:'isolated-central'},null,2),{flag:'wx',mode:0o600});
      console.log(JSON.stringify({ok:true,slot:report.slot,file}));
    }
  }
}catch(e){
  const reason=/^QA_[\w.]+$/.test(e.message)?e.message:'QA_INPUT_OR_RUNTIME_FAILED';
  console.error(JSON.stringify({ok:false,reason}));
  process.exitCode=1;
}
