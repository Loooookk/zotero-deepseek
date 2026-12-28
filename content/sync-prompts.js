/* 可选。只同步快捷提问和任务文字，保留每台设备自己的模型选择。
 * 历史用父版本形成分支；并发编辑始终保留本机，另一份存入本机冲突目录。 */
var DSPromptSync=(()=>{
  const modes=["qa","summary","methods","innovations","compare","organize","translate"];
  const blank="0".repeat(64),pattern=/^zdp1-([a-f0-9]{64})-([a-f0-9]{64})\.json$/;
  const check=x=>{if(!x)throw Error("提示词数据不完整");};
  function copy(v){
    check(!v.invalid&&Array.isArray(v.items)&&v.items.length<=512);
    const tasks={},ids=new Set(),names=new Set();
    for(const k of modes){
      const text=v.tasks?.[k]?.instruction;
      if(text){check(typeof text==="string"&&text.length<=65536);tasks[k]={instruction:text};}
    }
    const items=v.items.map(({id,name,prompt})=>{
      check([id,name,prompt].every(s=>typeof s==="string"&&s.trim()&&s.length<=65536));
      check(id.length<=128&&!ids.has(id)&&!names.has(name.trim()));
      ids.add(id);names.add(name.trim());
      return {id,name:name.trim(),prompt:prompt.trim()};
    });
    const out={items,tasks};
    check(JSON.stringify(out).length<500000);
    return out;
  }
  return {async run(plugin,dav){
    const result={uploaded:0,downloaded:0,conflicts:0,skipped:0};
    const folder=PathUtils.join(plugin.backup.root,"prompts-"+dav.stateKey);
    const path=PathUtils.join(folder,"state.json");
    const write=async (p,obj)=>{dav.check();await IOUtils.writeJSON(p,obj,{tmpPath:p+".tmp"});};
    await IOUtils.makeDirectory(folder,{createAncestors:true,ignoreExisting:true});
    const meta=await IOUtils.exists(path)?await IOUtils.readJSON(path):{head:blank,conflicts:[]};
    check(/^[a-f0-9]{64}$/.test(meta.head)&&Array.isArray(meta.conflicts));
    const tpl=plugin.templates,initial=tpl.read(),local=copy(initial),stamp=JSON.stringify(local);
    const digest=await dav.hash(stamp);
    const known=new Map(),parents=new Set();
    for(const name of await dav.list()){
      const match=pattern.exec(name);
      if(match){known.set(match[2],{name,parent:match[1]});parents.add(match[1]);}
    }
    const isDefault=stamp===JSON.stringify(copy({items:tpl.defaults()}));
    const changed=meta.local?meta.local!==digest:!isDefault;
    if(changed){
      const text=JSON.stringify({version:1,account:dav.account,parent:meta.head,templates:local});
      const hash=await dav.hash(text);
      if(!known.has(hash)&&await dav.put("zdp1-"+meta.head+"-"+hash+".json",text))result.uploaded++;
      meta.head=hash;
    }
    meta.local=digest;
    for(const [hash,{name,parent}] of known){
      if(parents.has(hash)||hash===meta.head||meta.conflicts.includes(hash))continue;
      let next=hash,steps=0;
      while(known.has(next)&&next!==meta.head&&++steps<=known.size)next=known.get(next).parent;
      if(steps>known.size){result.skipped++;continue;}
      const raw=await dav.get(name);
      check(raw.length<600000&&await dav.hash(raw)===hash);
      const env=JSON.parse(raw);
      check(env.version===1&&env.parent===parent&&env.account===dav.account);
      const remote=copy(env.templates),remoteLocal=await dav.hash(JSON.stringify(remote));
      if(remoteLocal===meta.local){if(!changed)meta.head=hash;continue;}
      if(next!==meta.head||changed){
        await write(PathUtils.join(folder,"conflict-"+hash+".json"),remote);
        meta.conflicts.push(hash);
        result.conflicts++;
        continue;
      }
      await write(PathUtils.join(folder,"previous-"+digest+".json"),local);
      if(JSON.stringify(copy(tpl.read()))!==stamp){result.skipped++;continue;}
      const profiles=[];
      for(const k of modes){
        const profileID=tpl.read().tasks[k]?.profileID;
        if(profileID){profiles.push({id:profileID});(remote.tasks[k]??={instruction:""}).profileID=profileID;}
      }
      dav.check();
      tpl.save(remote,profiles);
      meta.local=remoteLocal;meta.head=hash;result.downloaded++;
    }
    await write(path,meta);
    return result;
  }};
})();
