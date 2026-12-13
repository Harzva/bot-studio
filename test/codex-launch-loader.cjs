'use strict';
// Candidate-owned modules resolve to candidate files; unchanged dependencies
// resolve to the frozen repository. No product source is patched or copied.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const candidate=path.resolve(__dirname,'../src');
const repo=process.env.OPENBOT_SOURCE_REPO || path.resolve(__dirname,'..');
function loader() {
  if(fs.existsSync(path.join(candidate,'buddy-launch.js')))return name=>require(path.join(candidate,name));
  const cache=new Map();
  function load(file) {
    file=path.resolve(file);if(cache.has(file))return cache.get(file).exports;
    const m=new Module(file,module);cache.set(file,m);m.filename=file;m.paths=Module._nodeModulePaths(repo);
    m.require=id=>{
      if(id.startsWith('.')) {
        const relative=path.resolve(path.dirname(file),id);
        const choices=[relative,relative+'.js',relative+'.json'];const found=choices.find(x=>fs.existsSync(x)&&fs.statSync(x).isFile());
        if(found)return found.endsWith('.json')?JSON.parse(fs.readFileSync(found,'utf8')):load(found);
        const fallback=path.join(repo,'src',path.relative(candidate,relative));return require(fallback);
      }
      return Module.prototype.require.call(m,id);
    };
    m._compile(fs.readFileSync(file,'utf8'),file);return m.exports;
  }
  return name=>load(path.join(candidate,name));
}
module.exports={loader};
