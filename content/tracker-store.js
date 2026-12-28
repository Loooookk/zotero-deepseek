/* 题录按文库共享，评分、用户反馈和送审结果按科研项目隔离。独立数据库不修改 zotero.sqlite。 */
var DSTrackerStore = class DSTrackerStore {
  constructor() { this.pending = Promise.resolve(); }

  async init() {
    const { Sqlite } = ChromeUtils.importESModule("resource://gre/modules/Sqlite.sys.mjs");
    const dir = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek");
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    this.db = await Sqlite.openConnection({ path: PathUtils.join(dir, "literature.sqlite") });
    for (const sql of [
      "CREATE TABLE IF NOT EXISTS keyword_alerts (pid TEXT,paper INTEGER,stamp INTEGER,PRIMARY KEY(pid,paper))",
      "CREATE TABLE IF NOT EXISTS publication_cache (lib INTEGER, ax TEXT, checked INTEGER, data TEXT, PRIMARY KEY(lib,ax))",
      "CREATE TABLE IF NOT EXISTS publication_feedback (lib INTEGER,pid TEXT,ax TEXT,doi TEXT,ignored INTEGER DEFAULT 0,notice TEXT DEFAULT '',PRIMARY KEY(lib,pid,ax,doi))",
      "CREATE TABLE IF NOT EXISTS monitors (pid TEXT PRIMARY KEY, lib INTEGER, config TEXT, enabled INTEGER)",
      "CREATE TABLE IF NOT EXISTS sources (lib INTEGER, name TEXT, data TEXT, PRIMARY KEY(lib,name))",
      "CREATE TABLE IF NOT EXISTS papers (id INTEGER PRIMARY KEY, lib INTEGER, data TEXT, revision INTEGER DEFAULT 1, seen INTEGER)",
      "CREATE INDEX IF NOT EXISTS libid ON papers(lib,id)",
      "CREATE TABLE IF NOT EXISTS aliases (lib INTEGER, alias TEXT, paper INTEGER, PRIMARY KEY(lib,alias))",
      "CREATE TABLE IF NOT EXISTS matches (pid TEXT, paper INTEGER, revision INTEGER, generation TEXT, level TEXT, score INTEGER, detail TEXT, feedback TEXT DEFAULT '', ai TEXT, PRIMARY KEY(pid,paper))",
      "CREATE INDEX IF NOT EXISTS best ON matches(pid,level,score)",
      "CREATE TABLE IF NOT EXISTS ai_history (pid TEXT NOT NULL, paper INTEGER NOT NULL, stamp INTEGER NOT NULL, ai TEXT NOT NULL, PRIMARY KEY(pid,paper,ai))",
      "CREATE INDEX IF NOT EXISTS ai_by_paper ON ai_history(paper,pid,stamp DESC)",
      "CREATE INDEX IF NOT EXISTS ai_current ON matches(pid,paper) WHERE ai IS NOT NULL",
      "CREATE TABLE IF NOT EXISTS reviews (pid TEXT, paper INTEGER, stamp INTEGER, content TEXT, PRIMARY KEY(pid,paper,content))",
      "CREATE INDEX IF NOT EXISTS daily ON reviews(pid,stamp)",
      "CREATE TABLE IF NOT EXISTS audit (lib INTEGER, source TEXT, stamp INTEGER, msg TEXT)",
      "CREATE INDEX IF NOT EXISTS recent ON audit(lib,stamp)"
    ]) await this.db.execute(sql);
    // 旧版只有当前研读。先迁移，再允许采集、重筛或覆盖。保留原 JSON 便于重复导入时准确去重。
    await this.archiveCurrent();
  }

  static parseAI(raw) {
    if(raw==null)return null;
    try{
      const ai=JSON.parse(raw);
      if(ai && typeof ai==="object" && !Array.isArray(ai))return ai;
    }catch{}
    return {category:"历史记录",reason:"这条旧记录无法解析，原始内容已保留。",model:"未知模型",time:0};
  }
  async archiveCurrent(){
    const missing=await this.rows("pid paper ai",
      "SELECT m.pid,m.paper,m.ai FROM matches m WHERE m.ai IS NOT NULL "+
      "AND NOT EXISTS(SELECT 1 FROM ai_history h WHERE h.pid=m.pid AND h.paper=m.paper AND h.ai=m.ai)");
    if(!missing.length)return;
    await this.db.executeCached("INSERT OR IGNORE INTO ai_history(pid,paper,stamp,ai) VALUES(:pid,:paper,:stamp,:ai)",
      missing.map(r=>{
        const time=DSTrackerStore.parseAI(r.ai)?.time;
        return {...r,stamp:Number.isSafeInteger(time)?time:0};
      }));
  }
  async aiHistory(pid,lib,id){
    const history=await this.rows("paper ai active",
      "SELECT h.paper,h.ai,(m.ai=h.ai AND p.revision=m.revision) AS active FROM ai_history h "+
      "JOIN papers p ON p.id=h.paper JOIN matches m ON m.pid=h.pid AND m.paper=h.paper "+
      "WHERE h.pid=:pid AND p.lib=:lib AND h.paper=:id ORDER BY h.stamp DESC,h.rowid DESC",{pid,lib,id});
    return history.map(r=>({paper:r.paper,ai:DSTrackerStore.parseAI(r.ai),current:!!r.active}));
  }
  async saveAI(pid,lib,id,original,plan,answer) {
    const {revision,generation,modified}=plan;
    // 模型返回时可能已改题、合并或重筛。追随原题录的标识，切勿把旧结论写到复用的行号。
    const keys=DSTrackerStore.aliases(original);
    return this.write(()=>this.db.executeTransaction(async()=>{
      const candidates=await this.rows("id data revision",
        "SELECT p.id,p.data,p.revision FROM papers p JOIN matches m ON m.paper=p.id "+
        "WHERE m.pid=:pid AND p.lib=:lib AND p.id IN (SELECT paper FROM aliases WHERE lib=:lib AND alias IN (:a,:b,:c,:d))",
        {pid,lib,a:keys[0],b:keys[1]||"",c:keys[2]||"",d:keys[3]||""});
      const possible=candidates.filter(r=>DSTrackerStore.compatible(original,JSON.parse(r.data)));
      const target=possible.find(r=>r.id===id) || (possible.length===1 && possible[0]);
      if(!target)throw Error("未能定位原项目文献，未覆盖其他研读结果。");
      const ai=JSON.stringify(answer);
      await this.db.execute("INSERT OR IGNORE INTO ai_history(pid,paper,stamp,ai) VALUES(:pid,:paper,:stamp,:ai)",
        {pid,paper:target.id,stamp:answer.time,ai});
      if(target.id!==id || target.revision!==revision || (await this.config(pid))?.modified!==modified)return false;
      await this.db.execute("UPDATE matches SET ai=:ai WHERE pid=:pid AND paper=:id AND revision=:revision AND generation=:generation",
        {pid,id,revision,generation,ai});
      const [{n}]=await this.rows("n","SELECT changes() AS n");
      return n>0;
    }));
  }

  write(fn) {
    const result = this.pending.then(fn);
    this.pending = result.catch(() => {});
    return result;
  }
  async rows(fields, sql, params = {}) {
    const rows = await this.db.execute(sql, Object.keys(params).length ? params : null);
    return rows.map(row => Object.fromEntries(fields.split(" ").map(k => [k, row.getResultByName(k)])));
  }
  async config(pid) {
    const [row] = await this.rows("config", "SELECT config FROM monitors WHERE pid=:pid", { pid });
    return row ? JSON.parse(row.config) : null;
  }
  save(pid, lib, config) {
    return this.write(() => this.db.execute("REPLACE INTO monitors VALUES(:pid,:lib,:config,:enabled)",
      { pid, lib, config: JSON.stringify(config), enabled: Number(!!config.enabled) }));
  }
  async state(lib, name) {
    const [row] = await this.rows("data", "SELECT data FROM sources WHERE lib=:lib AND name=:name", { lib, name });
    return row ? JSON.parse(row.data) : {};
  }
  async checkpoint(lib, name, state, msg) {
    await this.db.execute("REPLACE INTO sources VALUES(:lib,:name,:data)", { lib, name, data: JSON.stringify(state) });
    await this.db.execute("INSERT INTO audit VALUES(:lib,:name,:stamp,:msg)", { lib, name, stamp: Date.now(), msg });
  }
  static aliases(p) {
    const title = p.title.normalize("NFKC").toLowerCase().replace(/[\s\p{P}$]/gu,"");
    const doi = p.doi?.toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//,"");
    const a = p.arxiv?.replace(/v\d+$/i,"").toLowerCase() || doi?.match(/^10\.48550\/arxiv\.(.+)$/)?.[1];
    return [doi && "d:"+doi, a && "a:"+a, title.length >= 14 && "t:"+title,
      !a && !doi && p.url && "u:"+p.url, !a && !doi && !p.url && "r:"+title+"|"+p.date+"|"+p.authors[0]].filter(Boolean);
  }

  // 同一 arXiv 号的版本与正式 DOI 建立映射。两个不同正式 DOI 仅同名时不合并。
  static compatible(a,b) {
    const doi = p => /^10\.48550\/arxiv\./i.test(p.doi) ? "" : p.doi;
    if (doi(a) && doi(b) && doi(a) !== doi(b)) return false;
    return !(a.arxiv && b.arxiv && a.arxiv !== b.arxiv);
  }
  static merge(a,b,source) {
    const pub = p => p.doi && !/^10\.48550\/arxiv\./i.test(p.doi);
    const newer = !a.title || (pub(b) && !pub(a)) ||
      (!!pub(b) === !!pub(a) && ((parseInt(b.version,10)||0) > (parseInt(a.version,10)||0) ||
        (b.updated || "") > (a.updated || "")));
    const data = { ...a };
    for (const key of ["title","arxiv","doi","url","date","journal","updated","version"]) {
      if (b[key] && (!data[key] || newer)) data[key] = String(b[key]);
    }
    if (b.version && (parseInt(b.version,10)||0) > (parseInt(a.version,10)||0)) data.version = b.version;
    if (b.doi && pub(b)) data.doi = b.doi;
    data.authors = b.authors?.length > (a.authors?.length||0) ? b.authors : a.authors || [];
    data.abstract = (b.abstract || "").length > (a.abstract || "").length ? b.abstract : a.abstract || "";
    // 不同来源补齐索引词和改题前的文字。原始全文不写入共享题录。
    for (const field of ["keywords","fulltextQueries"]) {
      const terms=[...new Set([a[field],b[field]].flatMap(v=>Array.isArray(v)?v:[]).filter(v=>typeof v==="string"&&v.trim()))];
      if(terms.length)data[field]=terms;
    }
    for(const [field,aliases] of [["title","alternateTitles"],["abstract","alternateAbstracts"]]){
      const variants=[...new Set([...(a[aliases]||[]),a[field],...(b[aliases]||[]),b[field]])]
        .filter(t=>typeof t==="string"&&t.trim()&&t!==data[field]);
      if(variants.length)data[aliases]=variants.slice(0,5);
      else delete data[aliases];
    }
    data.references = [...new Set([...(a.references||[]), ...(b.references||[]), b.citedSeed].filter(Boolean))];
    data.sources = [...new Set([...(a.sources||[]), ...(b.sources||[]), source].filter(Boolean))];
    data.versions = [...new Set([...(a.versions || []), ...(b.versions || []), b.arxiv && ("arXiv "+b.arxiv+(b.version?"v"+b.version:"")), b.doi].filter(Boolean))];
    if (a.title && (a.doi !== data.doi || a.version !== data.version) && (data.doi || data.version)) {
      data.change = Date.now();
    }
    return data;
  }

  async upsert(lib,p,name) {
    const ids = DSTrackerStore.aliases(p);
    if (!ids.length || !p.title.trim()) throw new Error("缺少文献标识，未提交本页。");
    const candidates = await this.db.executeCached("SELECT id,data FROM papers WHERE lib=:lib AND id IN (SELECT paper FROM aliases WHERE lib=:lib AND alias IN (:a,:b,:c,:d)) ORDER BY id",
      {lib,a:ids[0],b:ids[1]||"",c:ids[2]||"",d:ids[3]||""});
    let id, old = {};
    for (const row of candidates) {
      const other = JSON.parse(row.getResultByName("data")), oid = row.getResultByName("id");
      if (!DSTrackerStore.compatible(other,p) || !DSTrackerStore.compatible(old,other)) continue;
      if (!id) { id=oid; old=other; continue; }
      // 先后到达的正式版与预印本在第三条元数据提供关联时会合。
      old = DSTrackerStore.merge(old,other);
      await this.db.execute("UPDATE aliases SET paper=:id WHERE lib=:lib AND paper=:oid",{id,lib,oid});
      // 同一项目可能已经给两个版本分别打过标记。冲突时收藏优先，其次是已加入和忽略。
      // 两个版本的摘要可能不同。历史都转到合并后的题录，当前结论等待新研读。
      await this.db.execute("INSERT OR IGNORE INTO ai_history(pid,paper,stamp,ai) SELECT pid,:id,stamp,ai FROM ai_history WHERE paper=:oid",{id,oid});
      await this.db.execute("DELETE FROM ai_history WHERE paper=:oid",{oid});
      // 已产生的调用全数保留，不让旧行号复用导致其他文献误判为已送审。
      await this.db.execute("UPDATE reviews SET paper=:id,content='public:merged:'||rowid WHERE paper=:oid",{id,oid});
      await this.db.execute(
        "INSERT INTO matches(pid,paper,revision,generation,level,score,detail,feedback) "+
        "SELECT pid,:id,0,generation,level,score,detail,feedback FROM matches WHERE paper=:oid "+
        "ON CONFLICT(pid,paper) DO UPDATE SET revision=0,ai=NULL,feedback=CASE "+
        "WHEN 'star' IN (matches.feedback,excluded.feedback) THEN 'star' "+
        "WHEN 'added' IN (matches.feedback,excluded.feedback) THEN 'added' "+
        "WHEN 'ignored' IN (matches.feedback,excluded.feedback) THEN 'ignored' ELSE '' END",{id,oid});
      await this.db.execute("INSERT OR IGNORE INTO keyword_alerts SELECT pid,:id,stamp FROM keyword_alerts WHERE paper=:oid",{id,oid});
      await this.db.execute("DELETE FROM keyword_alerts WHERE paper=:oid",{oid});
      await this.db.execute("DELETE FROM matches WHERE paper=:oid",{oid});
      await this.db.execute("DELETE FROM papers WHERE id=:oid",{oid});
    }
    const data = JSON.stringify(DSTrackerStore.merge(old,p,name));
    if (id) {
      await this.db.executeCached("UPDATE papers SET data=:data,revision=revision+1 WHERE id=:id AND data!=:data",{id,data});
    } else {
      await this.db.executeCached("INSERT INTO papers (lib,data,seen) VALUES (:lib,:data,:seen)",{lib,data,seen:Date.now()});
      id=(await this.db.executeCached("SELECT last_insert_rowid() AS id"))[0].getResultByName("id");
    }
    await this.db.executeCached("INSERT OR IGNORE INTO aliases VALUES(:lib,:alias,:id)",ids.map(alias=>({lib,alias,id})));
    return id;
  }
  page(lib,name,papers,state,msg) {
    // 游标与完整页原子提交。失败时重读该页，不跳过任何记录。
    return this.write(()=>this.db.executeTransaction(async()=>{
      for (const p of papers) await this.upsert(lib,p,name);
      await this.checkpoint(lib,name,state,msg);
    }));
  }
  async list(pid,lib,filter,query,offset=0,options={}) {
    const params = {pid,lib};
    let where = " FROM matches m JOIN papers p ON p.id=m.paper WHERE m.pid=:pid AND p.lib=:lib";
    if(filter!=="ai")where+=" AND level!='shadow'";
    const history=" FROM ai_history h WHERE h.pid=m.pid AND h.paper=m.paper";
    let order="";
    if(filter==="ai"){
      where+=" AND EXISTS(SELECT 1"+history+")";
      order="(SELECT MAX(h.stamp)"+history+") DESC, ";
    }else if (["force","indexOnly","excluded"].includes(filter)){
      where+=" AND feedback!='ignored' AND "+DSTrackerStore.flag(filter);
      // 同日补入的旧题录不能盖过近期论文。兼容没有 JSON 扩展的 Zotero SQLite。
      const dateKey="instr(p.data,'\"date\":\"')";
      const date="(CASE WHEN "+dateKey+">0 THEN substr(p.data,"+dateKey+"+8,10) ELSE '' END)";
      order=date+" DESC, ";
      if(options.from&&options.until){
        where+=" AND "+date+" BETWEEN :from AND :until";
        params.from=options.from;params.until=options.until;
      }
      if(options.hideKnown)where+=" AND feedback!='added' AND instr(m.detail,'\"known\":true')=0";
    }else if (["star","ignored","added"].includes(filter)) { where+=" AND feedback=:filter"; params.filter=filter; }
    else if(filter!=="all") {
      where+=" AND feedback NOT IN ('ignored','added')";
      if (filter==="inbox") where+=" AND (level IN ('high','related') OR feedback='star') AND NOT "+DSTrackerStore.flag("excluded");
      else { where+=" AND level=:filter"; params.filter=filter; }
    }
    if(query) {where+=" AND instr(lower(p.data),lower(:query))>0"; params.query=query;}
    const [{n}]=await this.rows("n","SELECT count(*) AS n"+where,params);
    const sort=" ORDER BY "+order+DSTrackerStore.flag("force")+" DESC, (feedback='star') DESC, (level='high') DESC, (p.seen/86400000) DESC, (instr(detail,'\"protected\":true')>0) DESC, score DESC, id DESC";
    const page=()=>this.rows("id data detail level score feedback ai seen aiCount",
      "SELECT p.id,p.data,m.detail,level,score,feedback,CASE WHEN p.revision=m.revision THEN m.ai END AS ai,p.seen,"+
      "(SELECT count(*)"+history+") AS aiCount"+where+sort+" LIMIT 40 OFFSET :offset",{...params,offset});
    let rows=await page();
    if(Number.isSafeInteger(options.anchor)&&options.anchor>0&&!rows.some(r=>r.id===options.anchor)){
      const [hit]=await this.rows("slot","SELECT slot FROM (SELECT p.id AS targetID,ROW_NUMBER() OVER ("+sort+")-1 AS slot"+where+
        ") WHERE targetID=:anchor",{...params,anchor:options.anchor});
      if(hit){offset=Math.floor(hit.slot/40)*40;rows=await page();}
    }
    return {n, offset, rows:rows.map(r=>({...r,data:JSON.parse(r.data),detail:JSON.parse(r.detail),ai:DSTrackerStore.parseAI(r.ai)}))};
  }
  // 兼容 Zotero 未启用 JSON 扩展的 SQLite。detail 总是由本插件 JSON.stringify 生成。
  static flag(key){
    const mark={force:'"confirmed":true',indexOnly:'"indexOnly":true',excluded:'"forceExcluded":['}[key];
    if(!mark)throw Error("无效的追踪分类。");
    return "(instr(m.detail,'"+mark+"')>0)";
  }
  async counts(pid,lib) {
    const flags=["force","indexOnly","excluded"].map(k=>DSTrackerStore.flag(k)+" AS "+k).join(",");
    const rows=await this.rows("level feedback force indexOnly excluded n","SELECT level,feedback,"+flags+",count(*) AS n FROM matches m JOIN papers p ON p.id=m.paper WHERE pid=:pid AND lib=:lib AND level!='shadow' GROUP BY level,feedback,3,4,5",{pid,lib});
    const c={inbox:0,force:0,indexOnly:0,excluded:0,all:0,high:0,related:0,review:0,archive:0,star:0,ignored:0,added:0};
    for(const {level,feedback,force,indexOnly,excluded,n} of rows) {
      c.all+=n;
      if(feedback!=="ignored"){
        if(force)c.force+=n;
        if(indexOnly)c.indexOnly+=n;
        if(excluded)c.excluded+=n;
      }
      if(feedback)c[feedback]+=n;
      if(["added","ignored"].includes(feedback))continue;
      c[level]+=n;
      if(!excluded&&(["high","related"].includes(level)||feedback==="star"))c.inbox+=n;
    }
    const [{n}]=await this.rows("n","SELECT COUNT(DISTINCT h.paper) AS n FROM ai_history h JOIN papers p ON p.id=h.paper "+
      "JOIN matches m ON m.pid=h.pid AND m.paper=h.paper WHERE h.pid=:pid AND p.lib=:lib",{pid,lib});
    c.ai=n;
    return c;
  }
};
