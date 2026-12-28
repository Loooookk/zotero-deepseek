/* Zotero Storage 只同步常规文库条目及其附件。每台设备维护自己的单个托管附件，
 * 不调用远程 API，也不冒充云端已传输。暂存区只在本机，防止合并检查点先于附件保存。 */
var DSZoteroStore = (function(){
  const kinds=new Set(["chat","library","tracker","prompts"]);
  const file=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,209}$/;
  const id=/^[a-f0-9]{32}$/;
  const prefix="DeepSeek 同步快照 · ";
  const title=device=>prefix+device.slice(0,8);
  const filename=device=>"zds-v1-"+device+".zdsync";
  const hash=text=>DSChatSync.hash(text);
  const size=text=>new (Zotero.getMainWindow().TextEncoder)().encode(text).length;
  const join=(...args)=>PathUtils.join(...args);
  const MB=1024*1024, limit=64*MB, combined=192*MB;
  const corrupt="Zotero 同步快照校验失败，已停止写入。请检查附件是否完整。";
  const changed="Zotero 同步快照已变动，请完成原生同步后重试。";
  const offline="有同步快照尚未下载。请先完成 Zotero 数据与附件同步，再重试。";
  function ensure(yes,message=corrupt){
    if(!yes){const e=Error(message);e.publicMessage=message;throw e;}
  }
  async function guarded(work,message){
    try{return await work();}
    catch(e){if(e?.publicMessage)throw e;ensure(false,message);}
  }
  const mkdir=path=>IOUtils.makeDirectory(path,{createAncestors:true,ignoreExisting:true});
  async function read(path,max=limit){
    ensure(!Zotero.File.pathToFile(path).isSymlink());
    const stat=await IOUtils.stat(path);
    ensure(stat.type==="regular"&&stat.size<=max);
    return IOUtils.readUTF8(path);
  }
  async function write(path,raw,tmpPath=path+".tmp"){
    await IOUtils.writeUTF8(path,raw,{tmpPath,flush:true});
    ensure(await read(path)===raw,"Zotero 同步快照回读校验失败。暂存记录将在下次同步时重试。");
  }
  function validate(row){
    ensure(Array.isArray(row)&&row.length===3);
    const [kind,name,text]=row;
    ensure(kinds.has(kind)&&typeof name==="string"&&file.test(name)&&typeof text==="string"&&size(text)<=32*MB);
    const digest=/([a-f0-9]{64})\.json$/.exec(name);
    if(digest)ensure(hash(text)===digest[1]);
  }
  return class DSZoteroStore {
    constructor(cfg,check){
      const {lib,account,device}=cfg;
      ensure(id.test(device)&&/^[1-9]\d*$/.test(account)&&Number.isSafeInteger(lib)&&lib>0,
        "请检查 Zotero 个人账号和本机同步标识。");
      this.cfg={lib,account,device};
      this.enabled=kind=>kinds.has(kind)&&(!cfg.parts||cfg.parts[kind]===true);
      this.check=()=>{
        check();
        ensure(String(Zotero.Users.getCurrentUserID())===account&&Zotero.Libraries.userLibraryID===lib&&
          Zotero.Sync.Runner.enabled&&Zotero.Prefs.get("sync.storage.enabled")&&
          Zotero.Sync.Storage.Local.getModeForLibrary(lib)==="zfs",
          "请登录同一 Zotero 个人账号，并在 Zotero 中启用官方附件同步。");
      };
      this.root=join(Zotero.DataDirectory.dir,"zotero-deepseek-backups","zfs-"+account+"-"+device);
      this.pin=join(this.root,"attachment.key");
      this.records=new Map();
      this.own=[];
      this.pending=[];
      this.bytes=0;
      this.ready=false;
    }
    idle(){
      this.check();
      ensure(!Zotero.Sync.Runner.syncInProgress,"Zotero 正在同步，请等待同步完成后重试。");
    }
    identify(item){
      if(!item||item.deleted||item.libraryID!==this.cfg.lib||item.parentID||!item.isAttachment()||
          item.attachmentLinkMode!==Zotero.Attachments.LINK_MODE_IMPORTED_FILE)return null;
      const match=/^zds-v1-([a-f0-9]{32})\.zdsync$/.exec(item.attachmentFilename);
      return match&&item.getField("title")===title(match[1])?match[1]:null;
    }
    path(item,device){
      ensure(this.identify(item)===device,changed);
      const folder=Zotero.Attachments.getStorageDirectory(item);
      const path=join(folder.path,filename(device));
      ensure(item.getFilePath()===path);
      return path;
    }
    async load(item,device){
      const path=this.path(item,device);
      const local=Zotero.Sync.Storage.Local;
      const state=item.attachmentSyncState;
      ensure(state!==local.SYNC_STATE_IN_CONFLICT,"Zotero 中的同步快照存在附件冲突，请先解决原生同步冲突。");
      const missing=!await IOUtils.exists(path);
      if(missing||state===local.SYNC_STATE_TO_DOWNLOAD||state===local.SYNC_STATE_FORCE_DOWNLOAD){
        ensure(!this.readOnly,offline);
        // 有未上传的本机改动时不允许通过按需下载覆盖。
        ensure(state!==local.SYNC_STATE_TO_UPLOAD&&state!==local.SYNC_STATE_FORCE_UPLOAD,offline);
        this.idle();
        await guarded(()=>Zotero.Sync.Runner.downloadFile(item),offline);
        this.idle();
        ensure(await IOUtils.exists(path)&&item.attachmentSyncState===local.SYNC_STATE_IN_SYNC,offline);
      }
      ensure(!Zotero.Attachments.getStorageDirectory(item).isSymlink());
      const length=(await IOUtils.stat(path)).size;
      this.bytes+=length;
      ensure(length<=limit&&this.bytes<=combined,"Zotero 快照超出读取上限，请改用 WebDAV 或文件夹同步。");
      const raw=await read(path);
      const data=JSON.parse(raw);
      ensure(data?.format==="zds-storage-v1"&&data.account===this.cfg.account&&data.device===device&&
        Array.isArray(data.entries)&&data.entries.length<=100000&&data.digest===hash(JSON.stringify(data.entries)));
      const own=device===this.cfg.device;
      if(own){this.item=item;this.initial=hash(raw);this.ownBytes=length;}
      for(const row of data.entries)this.index(row,own);
    }
    index(row,own){
      validate(row);
      const [kind,name,text]=row,key=kind+"/"+name;
      ensure(!this.records.has(key)||this.records.get(key)===text);
      this.records.set(key,text);
      if(own)this.own.push(row);
    }
    async prepare(readOnly=false){
      return guarded(async()=>{
        this.idle();
        ensure(!this.ready);
        this.readOnly=readOnly;
        const search=new Zotero.Search();
        search.libraryID=this.cfg.lib;
        search.addCondition("itemType","is","attachment");
        search.addCondition("title","beginsWith",prefix);
        const ids=await search.search();
        const found=new Set();
        for(const key of ids){
          this.idle();
          const item=await Zotero.Items.getAsync(key);
          const device=this.identify(item);
          if(!device)continue;
          ensure(!found.has(device),"发现同一设备的多份 Zotero 快照，已停止写入，请先检查重复附件。");
          found.add(device);
          await this.load(item,device);
        }
        if(await IOUtils.exists(this.pin)){
          ensure(this.item?.key===await read(this.pin,32),
            "本机的 Zotero 快照已被移动、改名或删除。请先核对原附件或从回收站恢复。");
        }
        this.ownBytes??=512;
        if(await IOUtils.exists(this.root)){
          for(const path of await IOUtils.getChildren(this.root)){
            const name=PathUtils.filename(path);
            if(!/^[a-f0-9]{64}\.pending$/.test(name))continue;
            const raw=await read(path);
            ensure(hash(raw)+".pending"===name);
            const row=JSON.parse(raw);
            validate(row);
            // 用户已取消该类同步时，不提交上次停机前暂存的内容。
            if(!this.enabled(row[0]))continue;
            const key=row[0]+"/"+row[1];
            if(!this.records.has(key)){
              this.reserve(raw);
              this.index(row,true);
              this.dirty=true;
            }else ensure(this.records.get(key)===row[2]);
            this.pending.push(path);
          }
        }
        this.idle();
        this.ready=true;
        return {devices:found.size,pending:this.pending.length,files:this.records.size};
      },"无法读取 Zotero 同步快照，请检查附件与文库状态。");
    }
    reserve(raw){
      const addition=size(raw)+1;
      ensure(this.ownBytes+addition<=limit&&this.bytes+addition<=combined&&this.own.length<100000,
        "Zotero 单设备快照达到 64 MB 或总量达到 192 MB，请改用 WebDAV 或文件夹同步。");
      this.ownBytes+=addition;
      this.bytes+=addition;
    }
    async list(kind){
      this.check();ensure(this.ready&&this.enabled(kind));
      const prefix=kind+"/";
      return [...this.records.keys()].filter(k=>k.startsWith(prefix)).map(k=>k.slice(prefix.length)).sort();
    }
    async get(kind,name){
      this.check();ensure(this.ready&&this.enabled(kind)&&file.test(name));
      const key=kind+"/"+name;
      ensure(this.records.has(key));
      return this.records.get(key);
    }
    async put(kind,name,text){
      try{
        this.check();ensure(this.ready&&!this.readOnly&&this.enabled(kind));
        const row=[kind,name,text],key=kind+"/"+name;
        validate(row);
        if(this.records.has(key)){ensure(this.records.get(key)===text);return false;}
        const raw=JSON.stringify(row);
        this.reserve(raw);
        const path=join(this.root,hash(raw)+".pending");
        await mkdir(this.root);
        this.check();
        await write(path,raw);
        this.pending.push(path);
        this.index(row,true);
        this.dirty=true;
        return true;
      }catch(e){
        // 上层可能将单条失败计为跳过，仍在 commit 时给出可操作的错误。
        this.failure=e.publicMessage||"本机暂存同步快照失败，请检查磁盘空间和写入权限。";
        ensure(false,this.failure);
      }
    }
    async save(){
      const {device,account,lib}=this.cfg;
      const raw=JSON.stringify({format:"zds-storage-v1",account,device,entries:this.own,digest:hash(JSON.stringify(this.own))});
      ensure(size(raw)<=limit);
      if(!this.item){
        const path=join(this.root,filename(device));
        await write(path,raw);
        this.idle();
        try{
          this.item=await Zotero.Attachments.importFromFile({libraryID:lib,file:path,title:title(device),contentType:"application/octet-stream"});
        }finally{await IOUtils.remove(path,{ignoreAbsent:true}).catch(()=>{});}
      }else{
        const item=this.item,path=this.path(item,device);
        ensure(!Zotero.Attachments.getStorageDirectory(item).isSymlink());
        ensure(hash(await read(path))===this.initial,changed);
        const state=Zotero.Sync.Storage.Local;
        ensure([state.SYNC_STATE_TO_UPLOAD,state.SYNC_STATE_IN_SYNC,state.SYNC_STATE_FORCE_UPLOAD].includes(item.attachmentSyncState),changed);
        this.idle();
        await write(path,raw,join(this.root,"snapshot.tmp"));
      }
      ensure(await read(this.path(this.item,device))===raw,changed);
    }
    async commit(){
      return guarded(async()=>{
        this.check();ensure(this.ready&&!this.readOnly);
        if(this.pending.length){
          this.idle();
          if(this.dirty)await this.save();
          if(this.item){
            this.idle();
            const item=this.item;
            ensure(this.identify(item)===this.cfg.device,changed);
            if(item.attachmentSyncState===Zotero.Sync.Storage.Local.SYNC_STATE_IN_SYNC){
              item.attachmentSyncState="to_upload";
              await item.saveTx();
            }
            if(!await IOUtils.exists(this.pin))await write(this.pin,item.key);
          }
          this.check();
          for(const path of this.pending)await IOUtils.remove(path,{ignoreAbsent:true});
          this.pending=[];
          this.dirty=false;
        }
        this.ready=false;
        ensure(!this.failure,this.failure);
      },"无法保存 Zotero 快照，请检查磁盘和原生同步。暂存记录将在下次同步时重试。");
    }
  };
})();
