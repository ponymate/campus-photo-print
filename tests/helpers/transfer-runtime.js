const fs=require('node:fs'),vm=require('node:vm');
module.exports=auth=>{const module={exports:{}};vm.runInNewContext(fs.readFileSync('miniprogram/utils/transfer-runtime.js','utf8'),{module,setInterval,clearInterval,require:()=>auth});return module.exports;};
