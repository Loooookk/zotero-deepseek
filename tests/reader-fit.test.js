const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");

function setup(extraView=false) {
  function makeView() {
    const pdf = {
      currentScaleValue:"1.6",pagesCount:21,currentPageNumber:4,pdfDocument:{},
      container:{clientWidth:945,scrollWidth:1316}, width:1298,
      getPageView(idx) {
        assert.equal(idx,3);
        return {div:{getBoundingClientRect:()=>({width:this.width})}};
      },
      set currentScale(n) {this.currentScaleValue=String(n);}
    };
    return {pdf, calls:0, _iframeWindow:{PDFViewerApplication:{pdfViewer:pdf}},
      zoomPageWidth(){this.calls++;pdf.currentScaleValue="page-width";}};
  }
  const first=makeView(),second=extraView?makeView():null;
  const reader={itemID:9,type:"pdf",_internalReader:{_primaryView:first,_secondaryView:second,_lastView:second||first}};
  const env={Zotero:{Reader:{getByTabID:()=>reader}}};
  runInNewContext(readFileSync(join(__dirname,"../content/reader-fit.js"),"utf8"),env);
  const pane=Object.create(env.DSReaderFit.prototype);
  const win={Zotero_Tabs:{selectedID:"tab"},ZoteroContextPane:{collapsed:false}};
  const rail={classList:{contains:()=>false},getBoundingClientRect:()=>({width:420})};
  const box={top:120,bottom:800,width:380,height:680};
  Object.assign(pane,{win,rail,panel:{isConnected:true,getBoundingClientRect:()=>box},details:{tabID:"tab"},
    viewport:{getBoundingClientRect:()=>({top:100,bottom:850,height:750})},states:new Map(),itemID:9,button:{}});
  return {pane,first,second,win,box};
}

test("PDF 问答分栏宽度不足时临时适配，收起恢复原比例与页码",()=>{
  const {pane,first,win}=setup();
  pane.refresh();
  pane.refresh();
  assert.equal(first.calls,1);
  assert.equal(first.pdf.currentScaleValue,"page-width");
  win.ZoteroContextPane.collapsed=true;
  pane.refresh();
  assert.equal(first.pdf.currentScaleValue,"1.6");
  assert.equal(first.pdf.currentPageNumber,4);
  assert.equal(pane.states.size,0);
});

test("分栏时主动放大图片后，拖动宽度和关闭均不撤销放大",()=>{
  const {pane,first,win}=setup();
  pane.refresh();
  first.pdf.currentScale=2;
  pane.refresh();
  win.ZoteroContextPane.collapsed=true;
  pane.refresh();
  assert.equal(first.pdf.currentScaleValue,"2");
  assert.equal(first.calls,1);
});

test("原有过度放大、原生适配和当前页可见时均不强制改变",()=>{
  for(const [scale,width] of [["2.5",2000],["auto",1000],["page-fit",1020],["page-width",1000],["1",812]]) {
    const {pane,first}=setup();
    first.pdf.width=width;
    first.pdf.currentScaleValue=scale;
    pane.refresh();
    assert.equal(first.calls,0);
  }
});

test("未选中标签和不可见问答区不改缩放，适应栏宽按钮仅调整当前 PDF 窗格",()=>{
  const {pane,first,second,win,box}=setup(true);
  win.Zotero_Tabs.selectedID="other";pane.refresh();
  win.Zotero_Tabs.selectedID="tab";box.top=900;pane.refresh();
  assert.equal(first.calls+second.calls,0);
  box.top=120;pane.refresh(true);
  assert.equal(first.calls,0);assert.equal(second.calls,1);
  pane.refresh();pane.restore();
  assert.equal(first.pdf.currentScaleValue,"1.6");
  assert.equal(second.pdf.currentScaleValue,"page-width");
});
