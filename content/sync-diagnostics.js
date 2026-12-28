/* inspect 只读本机，compare 通过调用方授权的客户端读取云端分类。
 * 不启动同步，不读取口令。
 * 不调用 getUnsynced("collection") / getSkippedLibraries()，这些 API 在异常时会修复并写回。
 */
var DSSyncDiagnostics=(function(){
  "use strict";
  const card=(level,detail,action="")=>({level,detail,action});
  const pref=name=>Zotero.Prefs.get("sync."+name);
  // Zotero 11 queryAsync 用空格识别 SELECT 指令，首词后不能直接换行。
  const select=(sql,args)=>Zotero.DB.queryAsync(sql.replace(/^SELECT\s+/,"SELECT "),args);
  const digest=(type,value)=>DSChatSync.hash(JSON.stringify([type,value])).slice(0,12).toUpperCase();
  function stamp(date){
    const n=typeof date==="number"&&date<1e11?date*1000:date;
    return date&&Number.isFinite(+new Date(n))?new Date(n).toLocaleString("zh-CN"):"";
  }

  function account(lib,ctx){
    const runner=Zotero.Sync.Runner,uid=String(Zotero.Users.getCurrentUserID()||"");
    const ready=runner.enabled===true&&/^[1-9]\d*$/.test(uid);
    const skipped=JSON.parse(pref("librariesToSkip")||"[]");
    if(!Array.isArray(skipped)||!skipped.every(v=>typeof v==="string"))throw Error();
    const excluded=skipped.includes("L"+lib);
    const auto=pref("autoSync");
    const last=stamp(Zotero.Libraries.get(lib).lastSync);
    const errors=runner.getErrorsByLibrary?.(lib)?.length;
    const busy=!!runner.syncInProgress;
    ctx.enabled=ready&&!excluded;
    ctx.verified=!!(ctx.enabled&&last&&!busy&&errors===0);
    const parts=[ready?"账号指纹 "+digest("user",uid):"账号未就绪",excluded?"已排除我的文库":"已包含我的文库",
      auto?"自动同步开启":"自动同步关闭",last?"上次同步 "+last:"暂无同步时间"];
    if(busy)parts.push("同步进行中");
    if(errors)parts.push("文库同步报告 "+errors+" 项异常");
    const action=!ready?"请在 Zotero 设置中登录并完成首次同步。":
      excluded?"请在「设置 → 同步 → 选择文库」中勾选「我的文库」。":
      errors?"点击 Zotero 主窗口的同步错误图标查看详情。":
      busy?"完成后请重新诊断。":!last||!auto?"请点击 Zotero 主窗口右上角的同步按钮。":
      "两台电脑的账号指纹应相同。";
    return card(errors?"error":!ctx.enabled||!last?"warn":busy||!auto||!ctx.verified?"info":"ok",parts.join(" · "),action);
  }

  async function library(lib,ctx){
    // 与 Zotero 同步器一致，排除已嵌入 PDF 的外部批注。
    const [r]=await select(`SELECT
      (SELECT COUNT(*) FROM items i LEFT JOIN itemAnnotations a ON i.itemID=a.itemID
       WHERE i.libraryID=? AND i.synced=0 AND COALESCE(a.isExternal,0)=0) AS pending,
      (SELECT COUNT(*) FROM syncDeleteLog WHERE libraryID=?) AS removed,
      (SELECT COUNT(*) FROM syncQueue WHERE libraryID=?) AS queued`,[lib,lib,lib]);
    const pending=r.pending||r.removed||r.queued;
    return card(pending?"warn":ctx.verified?"ok":"info",
      "条目待上传 "+r.pending+" · 删除待同步 "+r.removed+" · 重试队列 "+r.queued,
      pending?"先完成 Zotero 文库同步，再检查跨设备记录。":"条目、分类和批注由 Zotero 账号同步，附件服务单独设置。");
  }

  async function collections(lib,ctx){
    const rows=await select(`SELECT c.key AS k,c.collectionName AS title,c.parentCollectionID AS parentID,
      c.synced,p.key AS parent,s.data AS snapshot,d.collectionID AS deleted
      FROM collections c
      LEFT JOIN collections p ON c.parentCollectionID=p.collectionID AND c.libraryID=p.libraryID
      LEFT JOIN deletedCollections d ON d.collectionID=c.collectionID
      LEFT JOIN syncCache s ON c.libraryID=s.libraryID AND c.key=s.key AND c.version=s.version
        AND s.syncObjectTypeID=(SELECT syncObjectTypeID FROM syncObjectTypes WHERE name='collection')
      WHERE c.libraryID=? ORDER BY c.key`,[lib]);
    const [queue]=await select(`SELECT
      (SELECT COUNT(*) FROM syncQueue WHERE libraryID=? AND syncObjectTypeID=t.syncObjectTypeID) AS retries,
      (SELECT COUNT(*) FROM syncDeleteLog WHERE libraryID=? AND syncObjectTypeID=t.syncObjectTypeID) AS removals
      FROM syncObjectTypes t WHERE t.name='collection'`,[lib,lib]);
    const active=rows.filter(r=>!r.deleted);
    const tree=new Map(active.map(r=>[r.k,r.parent||false]));
    let pending=0,missing=0,changed=0,roots=0,broken=false;
    const checked=new Set();
    for(const row of rows){
      if(!row.synced)pending++;
      if(row.deleted)continue;
      if(!row.parentID)roots++;
      if(row.parentID&&!row.parent)broken=true;
      const path=new Set();
      for(let key=row.k;key&&!checked.has(key);key=tree.get(key)){
        if(!tree.has(key)||path.has(key)){broken=true;break;}
        path.add(key);
      }
      for(const key of path)checked.add(key);
      let remote;
      try{remote=JSON.parse(row.snapshot)?.data;}catch{}
      if(typeof remote?.name!=="string"||!("parentCollection" in remote))missing++;
      else if(remote.name!==row.title||(remote.parentCollection||false)!==(row.parent||false)||remote.deleted)changed++;
    }
    // 使用账号内稳定的分类 key，不包含设备本地的 collectionID、版本号和树的展开状态。
    const hash=digest("tree-v1",active.map(r=>[r.k,r.title,r.parent||false]));
    const parts=[active.length+" 个分类（顶层 "+roots+"）","目录指纹 "+hash,
      "待同步 "+pending,"待删除 "+queue.removals,"重试 "+queue.retries,
      "本机缓存差异 "+changed,"缺少可比缓存 "+missing];
    if(broken)parts.push("层级异常");
    const needsSync=changed||queue.retries||pending||queue.removals;
    return card(broken?"error":needsSync?"warn":missing||!ctx.verified?"info":"ok",parts.join(" · "),
      broken?"请先保留本机备份并核对网页版目录，避免重置或移动分类。":
      "同一账号的目录指纹如不一致，请对照 Zotero 网页文库。本机缓存不代表云端实时状态。");
  }

  async function attachments(lib,ctx){
    const local=Zotero.Sync.Storage.Local,modes=Zotero.Attachments;
    const enabled=pref("storage.enabled")===true;
    const protocol=pref("storage.protocol");
    const dav=protocol==="webdav",official=protocol==="zfs"||protocol==="zotero";
    const download=pref("storage.downloadMode.personal");
    const onDemand=download==="on-demand";
    const rows=await select(`SELECT a.syncState AS state,a.linkMode AS mode,
      CASE WHEN a.contentType='application/pdf' OR substr(lower(a.path),-4)='.pdf' THEN 1 ELSE 0 END AS pdf,
      COUNT(*) AS n FROM itemAttachments a JOIN items i ON i.itemID=a.itemID
      WHERE i.libraryID=? AND NOT EXISTS
        (SELECT 1 FROM deletedItems d WHERE d.itemID=a.itemID OR d.itemID=a.parentItemID)
      GROUP BY state,mode,pdf`,[lib]);
    let files=0,pdfs=0,linked=0,up=0,down=0,forced=0,conflicts=0,unknown=0;
    for(const {mode,state,pdf,n} of rows){
      if(mode===modes.LINK_MODE_LINKED_FILE){if(pdf)linked+=n;continue;}
      if(![modes.LINK_MODE_IMPORTED_FILE,modes.LINK_MODE_IMPORTED_URL,modes.LINK_MODE_EMBEDDED_IMAGE].includes(mode))continue;
      files+=n;
      if(pdf)pdfs+=n;
      if(state===local.SYNC_STATE_TO_UPLOAD||state===local.SYNC_STATE_FORCE_UPLOAD)up+=n;
      else if(state===local.SYNC_STATE_TO_DOWNLOAD)down+=n;
      else if(state===local.SYNC_STATE_FORCE_DOWNLOAD)forced+=n;
      else if(state===local.SYNC_STATE_IN_CONFLICT)conflicts+=n;
      else if(state!==local.SYNC_STATE_IN_SYNC)unknown+=n;
    }
    const verified=!dav||pref("storage.verified")===true;
    const quota=official&&local.storageRemainingForLibrary?.has(lib);
    const parts=[!enabled?"文件同步关闭":dav?"WebDAV":official?"Zotero Storage":"未知服务",
      onDemand?"按需下载":download==="on-sync"?"同步时下载":"下载模式未知",
      "托管附件 "+files+"（PDF "+pdfs+"）","待上传 "+up,"待下载 "+(down+forced),"冲突 "+conflicts];
    if(linked)parts.push("外链 PDF "+linked+" 份不参与同步");
    if(unknown)parts.push("未知状态 "+unknown);
    if(enabled&&!verified)parts.push("WebDAV 未验证");
    if(quota)parts.push("存储空间预警");
    const warn=unknown||!verified||quota||up||forced||(!onDemand&&down)||(!dav&&!official);
    const action=!enabled?"请在 Zotero 同步设置中按需启用附件同步。":
      !verified?"请在 Zotero 同步设置中验证 WebDAV 服务器。":
      quota?"请检查 Zotero 官方存储的可用空间。":
      conflicts?"请在 Zotero 中处理文件冲突。":
      onDemand&&down?"按需下载时，打开附件才会下载。":"统计来自本机文件同步标记，未检查每个远端文件。";
    return card(!enabled?"info":conflicts?"error":warn?"warn":!ctx.verified||linked||onDemand&&down?"info":"ok",parts.join(" · "),action);
  }

  async function assistant(plugin){
    const info=plugin.syncService.info();
    const restore=await IOUtils.exists(plugin.backup.queue);
    const last=info.last;
    const modes={follow:"跟随 Zotero 的 WebDAV",dav:"独立 WebDAV",zotero:"Zotero Storage",folder:"本地文件夹",off:"仅本机保存"};
    const parts=[modes[info.mode]||"跨设备同步",info.automatic?"每 "+info.interval+" 分钟自动同步":"自动同步关闭"];
    if(restore)parts.push("等待恢复");
    if(info.changed)parts.push("授权范围已变化");
    if(info.active)parts.push("正在同步");
    if(info.warning)parts.push("上次同步有异常");
    if(last)parts.push("上次 "+stamp(last.time),(["folder","zotero"].includes(info.mode)?"写入 ":"上传 ")+last.uploaded,"接收 "+last.downloaded,
      "跳过 "+last.skipped,"冲突 "+last.conflicts);
    else parts.push("当前配置暂无同步记录");
    const level=restore||info.changed||info.warning||last?.conflicts||last?.skipped||(!info.available&&info.mode!=="off")?"warn":
      !info.available||!last||info.active||!info.automatic?"info":"ok";
    return card(level,parts.join(" · "),restore?"请先完成或取消恢复计划。":
      info.changed?"请核对当前账号和目标，重新确认同步范围。":
      info.warning?"请查看跨设备同步页面的错误信息。":
      last?.conflicts?"请核对已保留的冲突副本。":
      last?.skipped?"先完成文库同步，关闭正在编辑的记录后重试。":
      info.mode==="off"?"此设备只保留本机数据，仍可导出备份。":
      !info.available?"请在跨设备同步页面核对存储方式和配置。":info.mode==="zotero"?"仅计入本机写入，请等待 Zotero 完成附件同步。":info.mode==="folder"?"仅计入本机写入，请等待网盘同步。":"同步记录只反映本机的上次操作。");
  }

  // 按分类 key 比较。相同名称可指向不同分类，数据库 ID 在各台设备之间不可比较。
  function ancestry(tree,key){
    const seen=new Set(),names=[];
    while(key){
      if(seen.has(key)||!tree.has(key))throw Error();
      seen.add(key);
      const row=tree.get(key);
      names.push(row.title);
      key=row.parent;
    }
    return {ids:[...seen],names:names.reverse()};
  }
  function differences(local,cloud){
    const direct=[],indirect=[],removed=[],added=[];
    let moved=0,renamed=0;
    const path=entry=>entry?"我的文库 › "+entry.names.join(" › "):"未找到对应分类";
    const keys=new Set([...local.keys(),...cloud.keys()]);
    for(const key of keys){
      const a=local.get(key),b=cloud.get(key);
      const left=a?ancestry(local,key):null,right=b?ancestry(cloud,key):null;
      const diff=(where,label)=>where.push({label,level:"warn",detail:"本机 · "+path(left),action:"云端 · "+path(right)});
      if(!b){diff(removed,"仅本机有");continue;}
      if(!a){diff(added,"仅云端有");continue;}
      const parent=a.parent!==b.parent,name=a.title!==b.title;
      if(parent)moved++;
      if(name)renamed++;
      if(parent||name)diff(direct,parent&&name?"名称和上级不同":parent?"上级分类不同":"名称不同");
      else if(JSON.stringify(left)!==JSON.stringify(right))diff(indirect,"随祖先分类变化");
    }
    const all=[...direct,...removed,...added,...indirect];
    const detail=["本机 "+local.size+" 个","云端 "+cloud.size+" 个","受影响 "+all.length+" 个"];
    if(all.length)detail.push("上级不同 "+moved,"名称不同 "+renamed,"仅本机 "+removed.length,
      "仅云端 "+added.length,"仅祖先变化 "+indirect.length);
    if(all.length>30)detail.push("展示前 30 个");
    const action=all.length?"请保留两端备份，核对账号和我的文库同步设置，完成 Zotero 同步后重新对照。请勿直接重置或合并同名分类。":
      "当前分类名称和层级一致。若另一台电脑显示不同，请在那台电脑运行对照。此项不比较论文归属。";
    return [{label:"我的文库 · 云端分类对照",...card(all.length?"warn":"ok",detail.join(" · "),action)},
      ...all.slice(0,30)];
  }

  async function compareTrees(client,expired){
    const uid=Number(Zotero.Users.getCurrentUserID()),lib=Zotero.Libraries.userLibraryID;
    const guard=()=>{
      if(expired()||!Number.isSafeInteger(uid)||uid<=0||!Zotero.Sync.Runner.enabled||
        Number(Zotero.Users.getCurrentUserID())!==uid||Zotero.Libraries.userLibraryID!==lib)throw Error();
    };
    guard();
    const versions=async()=>{
      const result=await client.getVersions("user",uid,"collection",{});
      guard();
      const v=result?.versions;
      if(!v||typeof v!=="object"||Array.isArray(v)||!Number.isSafeInteger(Number(result.libraryVersion)))throw Error();
      return v;
    };
    const start=await versions(),keys=Object.keys(start),cloud=new Map(),local=new Map();
    if(keys.some(k=>!/^[A-Z0-9]{8}$/.test(k)||!Number.isSafeInteger(start[k])||start[k]<1))throw Error();
    // 限制单次在途请求。只用云端返回的分类标识，不发送本机名称、路径或项目数据。
    for(let from=0;from<keys.length;from+=100){
      guard();
      const batch=keys.slice(from,from+100);
      const groups=await Promise.all(client.downloadObjects("user",uid,"collection",batch));
      guard();
      for(const group of groups){
        if(group?.error||!Array.isArray(group?.json))throw Error();
        for(const row of group.json){
          const d=row?.data,k=row?.key;
          if(!batch.includes(k)||cloud.has(k)||row.version!==start[k]||typeof d?.name!=="string"||
            d.deleted||(d.key&&d.key!==k)||(d.parentCollection!==false&&typeof d.parentCollection!=="string"))throw Error();
          cloud.set(k,{title:d.name,parent:d.parentCollection||false});
        }
      }
    }
    // 分类变更或分批下载不全时，禁止把暂缺的分类报告为“仅本机有”。
    if(cloud.size!==keys.length)throw Error();
    const end=await versions();
    if(Object.keys(end).length!==keys.length||keys.some(k=>end[k]!==start[k]))throw Error();
    const rows=await select(`SELECT c.key AS k,c.collectionName AS title,c.parentCollectionID AS parentID,p.key AS parent
      FROM collections c LEFT JOIN collections p ON c.parentCollectionID=p.collectionID AND c.libraryID=p.libraryID
      LEFT JOIN deletedCollections d ON d.collectionID=c.collectionID
      WHERE c.libraryID=? AND d.collectionID IS NULL ORDER BY c.key`,[lib]);
    guard();
    for(const r of rows){
      if(r.parentID&&!r.parent)throw Error();
      local.set(r.k,{title:r.title,parent:r.parent||false});
    }
    return differences(local,cloud);
  }

  return class DSSyncDiagnostics{
    static async compare(client){
      let timer,expired=false;
      try{
        return await Promise.race([compareTrees(client,()=>expired),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error()),45000);})]);
      }catch{
        return [{label:"我的文库 · 云端分类对照",...card("error","无法获取同一时间段内完整的分类数据，未判定差异。",
          "请检查 Zotero 登录和网络，等同步结束后重试。也可直接对照网页版文库。")}];
      }finally{expired=true;clearTimeout(timer);}
    }
    static async inspect(plugin){
      const cards=[],ctx={};
      for(const [label,check] of [["Zotero 账号",account],["文库同步",library],["分类层级",collections],
        ["原生附件",attachments],["AI 数据",()=>assistant(plugin)]]){
        try{cards.push({label,...await check(Zotero.Libraries.userLibraryID,ctx)});}
        catch{cards.push({label,...card("warn","未能读取本机状态。","请等待文库载入后重新诊断。")});}
      }
      return cards;
    }
  };
})();
