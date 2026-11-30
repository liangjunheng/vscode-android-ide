const vs=acquireVsCodeApi(),img=document.getElementById('screen'),cv=document.getElementById('cv'),dev=document.getElementById('dev'),msg=document.getElementById('msg'),rec=document.getElementById('rec'),recIcon=document.getElementById('rec-icon'),recTimer=document.getElementById('rec-timer');
const ctx=cv.getContext('2d');let tm;
const send=m=>vs.postMessage(m);
let mode='emulator',target=cv,fw=0,fh=0;
document.getElementById('open-dm').onclick=()=>send({type:'openDM'});
const frame=document.getElementById('frame'),bk=document.getElementById('bk'),fg=document.getElementById('fg'),wrapEl=document.getElementById('wrap'),stage=document.getElementById('stage'),navigation=document.getElementById('navigation'),barEl=document.getElementById('bar');
let skin=null,frameOn=(vs.getState()||{}).frame!==false,skinOn=false,fScale=1;
const place=(el,x,y,w,h)=>{el.style.setProperty('left',x*100+'%','important');el.style.setProperty('top',y*100+'%','important');el.style.setProperty('width',w*100+'%','important');el.style.setProperty('height',h*100+'%','important')};
// 输入容器、帧和皮肤尺寸，首帧前按 1080x1920 占位；扣除顶部工具栏后，按 CSS 图标比例和留白同时约束画面/导航高度，无需迭代测量。
// 回归：npm test，tests/mirror-interaction.test.js 的 mirror layout/navigation 覆盖上下工具栏同宽、顶部首尾对齐、图标缩放、4px 留白、横竖屏和皮肤开关。
function layout(){
 const r=wrapEl.getBoundingClientRect(),W=Math.max(0,r.width-16),H=Math.max(0,r.height-8-barEl.offsetHeight);
 const live=frame.dataset.state==='live',on=live&&!!skin&&frameOn&&!(fw&&fh&&fw>fh);
 if(on!==skinOn||on){skinOn=on;frame.classList.toggle('skin',on)}
 const w=on?skin.lw:live?(fw||cv.width):1080,h=on?skin.lh:live?(fh||cv.height):1920;
 const css=getComputedStyle(navigation),padding=2*parseFloat(css.getPropertyValue('--nav-padding'));
 const ratio=parseFloat(css.getPropertyValue('--nav-icon-ratio'));
 // 图标始终按投屏宽度比例缩放，同时用上下留白约束整体高度。
 const s=w&&h?Math.min(W/w,Math.max(0,H-padding)/(h+w*ratio)):0;
 const icon=w*s*ratio,availableH=Math.max(0,H-padding-icon);
 const iconSize=icon+'px';
 navigation.style.setProperty('--nav-icon-size',iconSize);
 navigation.querySelectorAll('svg').forEach((svg) => { svg.style.width=iconSize; svg.style.height=iconSize; });
 frame.style.width=stage.style.width=w*s+'px';frame.style.height=h*s+'px';
 if(!on){for(const el of[cv,img])for(const k of['left','top','width','height','border-radius'])el.style.removeProperty(k);
  return W>0&&availableH>0?{w:W,h:availableH}:null}
 fScale=s;
 const f=[skin.dx/skin.lw,skin.dy/skin.lh,skin.dw/skin.lw,skin.dh/skin.lh];
 place(cv,...f);place(img,...f);place(fg,...f);for(const el of[cv,img])el.style.setProperty('border-radius',(skin.radius/skin.dw*100)+'% / '+(skin.radius/skin.dh*100)+'%','important');
 return{w:skin.dw*fScale,h:skin.dh*fScale};
}
// 同步加载/首帧/失败的展示状态；加载时清空帧尺寸，布局按 1080x1920 占位，live 仅由实际绘制成功触发。
// 回归：npm test，tests/mirror-interaction.test.js 的 mirror loading 验证占位比例、状态切换、首帧和异常。
function setPresentation(state,text){
 const changed=frame.dataset.state!==state;frame.dataset.state=state;
 document.getElementById('placeholder').hidden=state==='live';
 document.getElementById('placeholder-text').textContent=state==='error'?text:'正在加载...';
 if(state==='loading'){fw=0;fh=0}
 if(changed||state==='loading')layout();
}
let vpT;const sendVp=()=>{const s=layout(),d=devicePixelRatio||1;if(s)send({type:'viewport',w:Math.round(s.w*d),h:Math.round(s.h*d)})};
new ResizeObserver(()=>{layout();clearTimeout(vpT);vpT=setTimeout(sendVp,250)}).observe(wrapEl);
function setSkin(k){skin=k;if(k){bk.src=k.back;fg.src=k.mask||''}fg.style.visibility=k&&k.mask?'visible':'hidden';sendVp()}
document.getElementById('m-frame').onclick=()=>{frameOn=!frameOn;vs.setState({frame:frameOn});sendVp()};
const loadImg=u=>new Promise(r=>{const i=new Image();i.onload=()=>r(i);i.onerror=()=>r(null);i.src=u});
async function compose(m){
 try{
  const shot=await loadImg('data:image/png;base64,'+m.png);if(!shot||!skin)throw 0;
  const s=shot.width/skin.dw,c=document.createElement('canvas'),x=c.getContext('2d');
  if(m.mode==='frame'){
   c.width=Math.round(skin.lw*s);c.height=Math.round(skin.lh*s);
   x.save();x.beginPath();x.roundRect(skin.dx*s,skin.dy*s,skin.dw*s,skin.dh*s,skin.radius*s);x.clip();
   x.drawImage(shot,skin.dx*s,skin.dy*s,skin.dw*s,skin.dh*s);x.restore();
   const b=await loadImg(skin.back);if(b)x.drawImage(b,0,0,c.width,c.height);
   if(skin.mask){const k=await loadImg(skin.mask);if(k)x.drawImage(k,skin.dx*s,skin.dy*s,skin.dw*s,skin.dh*s)}
  }else{
   c.width=shot.width;c.height=shot.height;
   x.drawImage(shot,0,0);const k=skin.mask&&await loadImg(skin.mask);
   if(k){x.globalCompositeOperation='destination-out';x.drawImage(k,0,0,c.width,c.height)}
   else{x.clearRect(0,0,c.width,c.height);x.beginPath();x.roundRect(0,0,c.width,c.height,skin.radius*s);x.clip();x.drawImage(shot,0,0)}
  }
  send({type:'composed',data:c.toDataURL('image/png').split(',')[1]});
 }catch(e){send({type:'composed'})}
}
// 每次鼠标/触摸或键盘展开请求最新目录；device-selection-sync.test.js 执行真实绑定并断言查询消息。
dev.onpointerdown=e=>{if(e.button===0)send({type:'discoverDevices'})};
dev.onkeydown=e=>{if(['Enter',' ','ArrowDown','ArrowUp','F4'].includes(e.key))send({type:'discoverDevices'})};
dev.onchange=()=>send({type:'select',serial:dev.value});
document.querySelectorAll('[data-k]').forEach(b=>b.onclick=()=>send({type:'key',code:b.dataset.k}));
rec.onclick=()=>send({type:'record'});rotl.onclick=()=>send({type:'rotate',dir:-1});rotr.onclick=()=>send({type:'rotate',dir:1});shot.onclick=()=>send({type:'screenshot'});ref.onclick=()=>send({type:'reboot'});
more.onclick=e=>{const r=more.getBoundingClientRect();menu.style.left=Math.max(0,r.right-160)+'px';menu.style.top=r.bottom+'px';menu.style.display='block';e.stopPropagation()};
document.addEventListener('click',()=>menu.style.display='none');
document.getElementById('m-ext').onclick=()=>send({type:'ext'});document.getElementById('m-log').onclick=()=>send({type:'logcat'});;

// ---- Scrcpy H.264 Annex-B 解码 ----
// 视频输入严格按编码顺序确认消费，不再通过丢弃增量帧来控制积压；mirror-interaction.test.js验证顺序和确认边界。
let decoder,configData,spsKey,codecName,videoAckPending=false;
// 创建视频解码器并在实际绘制首帧后退出加载；npm test 的 mirror loading 和 navigation frame updates 验证真实回调。
function newDecoder(){
 if(decoder&&decoder.state!=='closed')decoder.close();
 decoder=new VideoDecoder({
  // 解码帧尺寸变化时同步画面和底部导航；npm test 的 mirror navigation frame updates 执行 output 并断言横屏尺寸更新。
  output:f=>{const acknowledge=videoAckPending;videoAckPending=false;try{const changed=fw!==f.displayWidth||fh!==f.displayHeight;if(cv.width!==f.displayWidth||cv.height!==f.displayHeight){cv.width=f.displayWidth;cv.height=f.displayHeight}fw=f.displayWidth;fh=f.displayHeight;if(changed)layout();ctx.drawImage(f,0,0);setPresentation('live');msg.textContent=fw+'×'+fh;if(acknowledge)send({type:'videoAck'})}catch(e){send({type:'decodeError',text:String(e&&e.message||e)});if(acknowledge)send({type:'videoAck'})}finally{try{f.close()}catch{}}},
  error:e=>{const acknowledge=videoAckPending;videoAckPending=false;send({type:'decodeError',text:String(e.message||e)});if(acknowledge)send({type:'videoAck'})}});
}
function onConfig(d){
 const key=Array.from(d.slice(0,16)).join();
 configData=d;
 const i=d.findIndex((b,k)=>k>=3&&d[k-3]===0&&d[k-2]===0&&d[k-1]===1&&(b&31)===7);
 const hex=x=>x.toString(16).padStart(2,'0');
 const codec=i>=0?'avc1.'+hex(d[i+1])+hex(d[i+2])+hex(d[i+3]):'avc1.640033';
 if(key!==spsKey||!decoder||decoder.state==='closed'){spsKey=key;codecName=codec;newDecoder();decoder.configure({codec,optimizeForLatency:true})}
}
function onVideo(kind,raw){
 const d=raw instanceof Uint8Array?raw:new Uint8Array(raw);
 if(kind==='config'){try{onConfig(d);send({type:'videoAck'})}catch(e){send({type:'decodeError',text:String(e&&e.message||e)});send({type:'videoAck'})}return}
 if(!decoder||decoder.state!=='configured'){send({type:'videoAck'});return}
 let data=d;
 if(kind==='key'&&configData){data=new Uint8Array(configData.length+d.length);data.set(configData);data.set(d,configData.length)}
 videoAckPending=true;
 try{decoder.decode(new EncodedVideoChunk({type:kind==='key'?'key':'delta',timestamp:performance.now()*1000,data}))}catch(e){videoAckPending=false;send({type:'decodeError',text:String(e&&e.message||e)});send({type:'videoAck'})}
}

// ---- 设备输入 ----
// 功能：用当前画面矩形将浏览器坐标转换为设备归一化坐标，包括离开画面的捕获位置。
// 输入：浏览器坐标、非空画面矩形；输出：限制在 0 到 1 之间的坐标。
// 验证：node --test tests/mirror-touch-input.test.js。
const rel=(e,r=target.getBoundingClientRect())=>({x:Math.min(1,Math.max(0,(e.clientX-r.left)/r.width)),y:Math.min(1,Math.max(0,(e.clientY-r.top)/r.height))});
// Scrcpy 和模拟器 gRPC 的协议均最多支持 10 个同时接触点。
const maxTouches=10,contacts=new Map(),moves=new Map();
let moveFrame=0;
// 功能：以一条宿主消息发送同一阶段内的设备接触变更。
// 输入：动作和归一化接触点；输出：带当前视频尺寸的触摸消息。
// 验证：node --test tests/mirror-touch-input.test.js。
function sendTouches(action,points){send({type:'touch',action,points,w:fw,h:fh})}
// 功能：每帧按指针合并移动；添加或释放触点前也同步发送已有移动，不跨越事件边界。
// 输入：当前画面的待发送移动；输出：按更新顺序发送最新坐标并清空本帧状态。
// 验证：node --test tests/mirror-touch-input.test.js。
function flushMoves(){
 if(moveFrame){cancelAnimationFrame(moveFrame);moveFrame=0}
 if(!moves.size)return;
 const rect=target.getBoundingClientRect(),points=[];
 for(const [id,e] of moves){const c=contacts.get(id),p={...c.point,...rel(e,rect)};c.point=p;points.push(p)}
 moves.clear();sendTouches(2,points);
}
// 功能：结束当前手势；失焦时给当前连接释放触点，重新加载时只清理旧会话的页面状态。
// 输入：是否仍应向当前会话发释放事件；输出：取消帧回调、清空联系人并释放浏览器捕获。
// 验证：node --test tests/mirror-touch-input.test.js。
function clearTouches(release){
 if(release&&mode!=='screencap'){flushMoves();if(contacts.size)sendTouches(1,Array.from(contacts.values(),c=>c.point))}
 if(moveFrame){cancelAnimationFrame(moveFrame);moveFrame=0}
 moves.clear();const ids=[...contacts.keys()];contacts.clear();
 for(const id of ids)if(target.hasPointerCapture(id))target.releasePointerCapture(id);
}
// 功能：绑定画面的原生指针输入；按下无需等待鼠标合成事件，拖出画面仍可收到释放。
// 输入：画面元素及当前模式；输出：实时触摸、截图单指点击/滑动和原有滚轮、键盘消息。
// 验证：node --test tests/mirror-touch-input.test.js tests/mirror-interaction.test.js。
function bind(el){
 el.onpointerdown=e=>{
  const id=e.pointerId;
  if(e.button!==0||el!==target||!fw||!fh||contacts.has(id)||contacts.size>=(mode==='screencap'?1:maxTouches))return;
  e.preventDefault();el.setPointerCapture(id);
  const point={id:e.pointerType==='mouse'?-1:id,...rel(e)},first=contacts.size===0;
  flushMoves();contacts.set(id,{point,t:Date.now()});
  if(first){el.focus();send({type:'wake'})}
  if(mode!=='screencap')sendTouches(0,[point]);
 };
 el.onpointermove=e=>{
  const id=e.pointerId;
  if(el!==target||!contacts.has(id))return;
  if(e.pointerType==='mouse'&&!(e.buttons&1)){end(e,false);return}
  if(mode==='screencap')return;
  moves.delete(id);moves.set(id,{clientX:e.clientX,clientY:e.clientY});
  if(!moveFrame)moveFrame=requestAnimationFrame(flushMoves);
 };
 // 功能：正常抬手提交最后一个移动和释放；取消或失去捕获时使用最后已知点，截图模式不触发点击。
 // 输入：当前元素收到的完整指针事件和取消状态；输出：该接触点只释放一次。
 // 验证：node --test tests/mirror-touch-input.test.js。
 function end(e,canceled){
  const id=e.pointerId,c=contacts.get(id);if(!c||el!==target)return;
  flushMoves();contacts.delete(id);
  if(mode!=='screencap')sendTouches(1,[canceled?c.point:{...c.point,...rel(e)}]);
  else if(!canceled){const u=rel(e),p=c.point;
   if(Math.hypot(u.x-p.x,u.y-p.y)<0.015)send({type:'tap',x:u.x,y:u.y});
   else send({type:'swipe',x:p.x,y:p.y,x2:u.x,y2:u.y,ms:Date.now()-c.t});
  }
  if(el.hasPointerCapture(id))el.releasePointerCapture(id);
 }
 el.onpointerup=e=>end(e,false);el.onpointercancel=el.onlostpointercapture=e=>end(e,true);
 el.onwheel=e=>{e.preventDefault();const p=rel(e);
  if(mode!=='screencap')send({type:'scroll',...p,w:fw,h:fh,v:-Math.sign(e.deltaY)*Math.min(1,Math.abs(e.deltaY)/100)});
  else{const s=e.deltaY>0?[.5,.65,.5,.35]:[.5,.35,.5,.65];send({type:'swipe',x:s[0],y:s[1],x2:s[2],y2:s[3],ms:200})}};
 el.onkeydown=e=>{const map={Backspace:67,Enter:66,Escape:4,ArrowUp:19,ArrowDown:20,ArrowLeft:21,ArrowRight:22,Tab:61};
  if(map[e.key]){send({type:'key',code:map[e.key]});e.preventDefault()}
  else if(e.key.length===1&&!e.metaKey&&!e.ctrlKey){send({type:'text',text:e.key});e.preventDefault()}};
}
bind(img);bind(cv);
addEventListener('blur',()=>clearTouches(true));

// 功能：切换投屏画面和传输；新连接开始前清除旧连接的指针状态，保持首帧加载占位。
// 输入：新投屏模式；输出：切换画面元素并恢复加载状态，不向新连接发送旧事件。
// 验证：node --test tests/mirror-touch-input.test.js tests/mirror-interaction.test.js。
function setMode(m){clearTouches(true);mode=m;const c=m!=='screencap';target=c?cv:img;cv.style.display=c?'block':'none';img.style.display=c?'none':'block';setPresentation('loading')}
// 图片加载完成代表截图首帧可显示；npm test 的 mirror loading 验证未完成、成功及图片错误状态。
img.onload=()=>{if(mode==='screencap')setPresentation('live')};
img.onerror=()=>{if(mode==='screencap'){const text='投屏画面加载失败';msg.textContent=text;setPresentation('error',text)}};
// 绘制模拟器 RGBA 帧后退出加载，尺寸/方向变化同步布局视口；npm test 的 mirror loading/navigation frame updates 验证。
function onRgba(m){const d=m.data instanceof Uint8Array?m.data:new Uint8Array(m.data);
 const changed=fw!==m.w||fh!==m.h;if(cv.width!==m.w||cv.height!==m.h){cv.width=m.w;cv.height=m.h}const wasLand=fw>fh;fw=m.w;fh=m.h;if(changed)layout();if((fw>fh)!==wasLand)sendVp();
 ctx.putImageData(new ImageData(new Uint8ClampedArray(d.buffer,d.byteOffset,m.w*m.h*4),m.w,m.h),0,0);
 setPresentation('live');msg.textContent=fw+'×'+fh+' · emulator';send({type:'ack'})}
// 输入设备快照，保留原生按钮并安全更新完整名称；device-manager-ui 的 device dropdown 回归断言选项/空态，LOGCAT_BROWSER=1 的 Device Tools browser 回归在深浅主题及窄屏断言标签省略、箭头分隔和刷新后结构。
function renderDevices(m){
 const selected=m.devices.find(d=>d.serial===m.serial&&d.state==='device');
 document.body.classList.toggle('empty',!selected);
 dev.replaceChildren(dev.querySelector('button'));
 const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent=m.devices.length?'Select Device':'No devices';dev.appendChild(placeholder);
 for(const d of m.devices){const option=document.createElement('option');option.value=d.serial;option.textContent=d.label+' ('+d.serial+')'+(d.state==='device'?'':' ('+d.state+')');option.disabled=d.state!=='device';option.title=d.serial;dev.appendChild(option)}
 dev.value=selected?selected.serial:'';dev.title=selected?selected.label+' ('+selected.serial+')':'Select Device';tdot.style.display=selected?'block':'none';
 const physical=selected&&selected.physical;document.getElementById('tic-d').innerHTML=physical?deviceIcons['physical-dark']:deviceIcons['virtual-dark'];document.getElementById('tic-l').innerHTML=physical?deviceIcons['physical-light']:deviceIcons['virtual-light'];
 if(!selected){msg.textContent=m.devices.length?'Select a device.':'No devices connected.';img.removeAttribute('src');ctx.clearRect(0,0,cv.width,cv.height)}
}
// 功能：把宿主录屏状态显示在按钮内，使用开始时间而不是累加计时回调。
// 输入：录制状态及宿主开始时间戳；输出：更新图标、计时和停止按钮的可访问名称。
// 验证：node --test tests/mirror-interaction.test.js。
function setRecording(m){
 const on=m.on===true;
 rec.classList.toggle('on',on);
 rec.title=on?'Stop recording':'Record screen';rec.setAttribute('aria-label',rec.title);
 recIcon.hidden=on;recTimer.hidden=!on;
 clearInterval(tm);tm=undefined;
 if(!on){recTimer.textContent='0:00';return}
 const recordingStartedAt=m.startedAt;
 // 功能：根据当前时间更新按钮文本；页面暂时不刷新时不会累计误差。
 // 验证：node --test tests/mirror-interaction.test.js。
 const render=()=>{const s=Math.max(0,Math.floor((Date.now()-recordingStartedAt)/1000));recTimer.textContent=Math.floor(s/60)+':'+String(s%60).padStart(2,'0')};
 render();tm=setInterval(render,250);
}
addEventListener('message',({data:m})=>{
 // 接收帧消息并同步截图模式画面与底部导航；npm test 的 mirror navigation frame updates 验证尺寸和布局调用。
 if(m.type==='video')onVideo(m.kind,m.data);
 else if(m.type==='rgba')onRgba(m);
 else if(m.type==='recording')setRecording(m);
 else if(m.type==='frame'){fw=m.w;fh=m.h;img.src='data:image/png;base64,'+m.data;layout();msg.textContent=m.w+'×'+m.h}
 else if(m.type==='mode'){setMode(m.mode);spsKey=undefined;codecName=undefined;if(m.mode==='scrcpy'&&typeof VideoDecoder==='undefined')send({type:'noDecoder'})}
 else if(m.type==='loading'){clearTouches(true);setPresentation('loading')}
  else if(m.type==='devices')renderDevices(m);
 else if(m.type==='select'){dev.value=m.serial}
 else if(m.type==='skin')setSkin(m.skin);
 else if(m.type==='compose')compose(m);
 else if(m.type==='error'){msg.textContent=m.text;if(frame.dataset.state!=='live')setPresentation('error',m.text)};});
send({type:'ready'});
