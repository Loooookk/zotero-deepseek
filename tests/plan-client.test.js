const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");

function fixture() {
  const sent = [], tokens = [];
  const data = {Zotero:{getMainWindow:()=>({})},URL, AbortController};
  for(const m of ["plan-runtime","plan-client"])
    runInNewContext(readFileSync(join(__dirname,"../content/"+m+".js"),"utf8"),data);
  const io = {AbortController, shutdown(){}, async request(o) {sent.push(o);return io.respond(o);}};
  const auth = {async token(id,signal,rejected) {tokens.push([id,rejected]); return rejected ? "renewed" : "granted";},shutdown(){}};
  const client = new data.DSPlanClient(io,auth);
  const meter = {payload:{model:"model-choice",messages:[
    {role:"system",content:"instruction"},
    {role:"user",content:"question"},
    {role:"assistant",content:"previous response"},
    {role:"user",content:[{type:"text",text:"figure 1"},{type:"image_url",image_url:{url:"data:image/png;base64,AQ=="}}]},
  ]}};
  return {sent,tokens,io,client,meter,data};
}
const sse = obj => "event: "+obj.type+"\r\ndata: "+JSON.stringify(obj)+"\r\n\r\n";
const delta = sse({type:"response.output_text.delta",delta:"晶体"});
const finish = sse({type:"response.completed",response:{status:"completed",usage:{input_tokens:33,output_tokens:4},
  output:[{type:"message",content:[{type:"output_text",text:"晶体结构"}]}]}});

test("订阅模型仅显示当前账号有权列出的项目，按服务器顺序呈现",async()=>{
  const {io,client}=fixture();
  io.respond=({url,method,bearer})=>{
    assert.equal(url,"https://api.openai.com/v1/models");
    assert.equal(method,"GET");assert.equal(bearer,"granted");
    return {models:[{visibility:"hide",slug:"hidden"},{visibility:"list",slug:"two",display_name:"second"},{visibility:"list",slug:"one"}]};
  };
  const models=await client.models("profile");
  assert.equal(models.map(m=>m.id).join(" "),"two one");
  assert.equal(models[0].display_name,"second");
});

test("套餐流式请求支持上下文、图表和 JSON 任务，按完整事件交付，不重复末尾文本",async()=>{
  const {io,client,meter}=fixture();
  io.respond=({read,body,url})=>{
    assert.equal(url,"https://api.openai.com/v1/responses");
    const p=JSON.parse(body);
    assert.deepEqual(Object.keys(p).sort(),["input","instructions","model","store","stream"]);
    assert.equal(p.store,false);assert.equal(p.stream,true);
    assert.match(p.instructions,/instruction[\s\S]+JSON/);
    assert.deepEqual(p.input.map(v=>v.role),["user","assistant","user"]);
    assert.equal(p.input[2].content[1].type,"input_image");
    const input=": comment\n\n"+delta+finish.trim();
    for(let i=1;i<input.length;i++) read(input.slice(0,i),false);
    return read(input,true);
  };
  let text="";
  assert.equal(await client.chat("a",meter,{jsonMode:true,onDelta:s=>text+=s}),"晶体结构");
  assert.equal(meter.usage.input_tokens,33);
  assert.equal(text,"晶体结构");
});

test("回答中断、配额耗尽或网络错误均不重发，不会回退付费 API",async()=>{
  for(const mode of ["disconnect","network","limit","failed","incomplete"]){
    const {client,meter,sent,io,data}=fixture();
    io.respond=({read})=>{
      if(mode==="disconnect") return read(delta+"data: [DONE]\n\n",true);
      if(mode==="network") throw data.DSPlanRuntime.failure(0);
      if(mode==="limit") throw data.DSPlanRuntime.failure(429);
      return read(sse({type:"response."+mode,response:{error:{code:"test",message:"do-not-display"}}}),true);
    };
    await assert.rejects(client.chat("a",meter,{}),e=>!e.message.includes("do-not-display"));
    assert.equal(sent.length,1);
    assert.equal(sent[0].bearer,"granted");
  }
});

test("401 只续期一次，失败后不循环请求",async()=>{
  const {client,meter,sent,tokens,io,data}=fixture();
  io.respond=()=>{throw data.DSPlanRuntime.failure(401);};
  await assert.rejects(client.chat("b",meter,{}),/重新登录/);
  assert.equal(sent.length,2);
  assert.deepEqual(tokens,[["b",undefined],["b","granted"]]);
  assert.equal(sent[1].bearer,"renewed");
});

test("只取消选定配置的生成，其他设备配置的请求不受影响",async()=>{
  const {client,meter,io,sent}=fixture();
  io.respond=({signal})=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error("abort"))));
  const a=client.chat("a",meter,{}), b=client.chat("b",meter,{});
  await new Promise(resolve=>setImmediate(resolve));
  client.cancel("a");
  await assert.rejects(a,/abort/);
  assert.equal(sent[1].signal.aborted,false);
  client.shutdown();
  await assert.rejects(b,/abort/);
});

test("运行环境拒绝把授权送到自定义地址，禁止跨端点使用令牌",async()=>{
  const {data}=fixture();
  data.Zotero.getMainWindow=()=>({atob,btoa,AbortController});
  const rt=data.DSPlanRuntime.create();
  for(const url of ["https://api.example.org/v1/responses","https://auth.openai.com/api/accounts/oauth/token","https://api.openai.com/v1/chat/completions"]){
    await assert.rejects(rt.request({url,method:"POST",bearer:"test"}),e=>e.code==="PLAN_FAILED");
  }
  await assert.rejects(rt.request({url:"https://api.openai.com/v1/models",method:"GET"}),e=>e.code==="PLAN_FAILED");
});

test("授权页通过 Zotero 的系统浏览器入口打开，非官方地址不启动",()=>{
  const {data}=fixture(), opened=[];
  data.Zotero.getMainWindow=()=>({atob,btoa,AbortController});
  data.Zotero.launchURL=url=>opened.push(url);
  const rt=data.DSPlanRuntime.create();
  const url="https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=demo";
  rt.open(url);
  for(const address of ["http://auth.openai.com/api/accounts/authorize",
    "https://auth.openai.com.example.org/api/accounts/authorize","https://auth.openai.com/other",
    "https://user@auth.openai.com/api/accounts/authorize"]) assert.throws(()=>rt.open(address));
  assert.deepEqual(opened,[url]);
});
