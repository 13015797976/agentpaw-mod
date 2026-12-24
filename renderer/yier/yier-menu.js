"use strict";(()=>{(function(){if(!(typeof document>"u")){var e="yier-pet-style";if(!document.getElementById(e)){var t=document.createElement("style");t.id=e,t.textContent=`* { box-sizing: border-box; }\r
:root {\r
  color-scheme: light;\r
  --menu-text: #56323c;\r
  --menu-border: #e1a8ba;\r
  --menu-bg: linear-gradient(155deg, #fff5f8fa, #fde1eafa);\r
  --menu-shadow: #6e354730;\r
  --menu-inset: #fffafc;\r
  --menu-hover-bg: #f7cad8;\r
  --menu-active-bg: #efbacb;\r
  --menu-hover-text: #47242e;\r
  --menu-divider: #ebc2cf;\r
  --submenu-slide: -4px;\r
  font: 14px/1.25 system-ui, "Microsoft YaHei", sans-serif;\r
  color: var(--menu-text);\r
}\r
:root[data-theme="cool"],\r
:root[data-character="\u5E03\u5E03"] {\r
  --menu-text: #46271b;\r
  --menu-border: #b07c5e;\r
  --menu-bg: linear-gradient(155deg, #f6e7dcfa, #e9cbb5fa);\r
  --menu-shadow: #48241c3d;\r
  --menu-inset: #fdf5ef;\r
  --menu-hover-bg: #dcb093;\r
  --menu-active-bg: #cf9e7d;\r
  --menu-hover-text: #3a1e13;\r
  --menu-divider: #d2ad94;\r
}\r
:root[data-expand="left"] {\r
  --submenu-slide: 4px;\r
}\r
html, body {\r
  width: 100%;\r
  height: 100%;\r
  margin: 0;\r
  padding: 0;\r
  user-select: none;\r
  overflow: hidden;\r
  background: transparent;\r
}\r
.menu-stage {\r
  position: relative;\r
  width: 100%;\r
  height: 100%;\r
  --level-2-offset: 179px;\r
  --level-3-offset: 295px;\r
}\r
.menu-panel {\r
  position: absolute;\r
  padding: 4px;\r
  border: 1px solid var(--menu-border);\r
  border-radius: 10px;\r
  background: var(--menu-bg);\r
  box-shadow: 0 2px 5px var(--menu-shadow), inset 0 1px var(--menu-inset);\r
}\r
.menu-panel[hidden] {\r
  display: none;\r
}\r
.menu-root {\r
  top: 5px;\r
  min-width: 170px;\r
  width: max-content;\r
  max-height: calc(100% - 10px);\r
  overflow-y: auto;\r
  overscroll-behavior: contain;\r
  scrollbar-width: thin;\r
}\r
.menu-panel.is-scrollable {\r
  max-height: calc(100% - 10px);\r
  overflow-y: auto;\r
  overscroll-behavior: contain;\r
  scrollbar-width: thin;\r
}\r
.menu-stage.compact .menu-root,\r
.menu-stage.compact .menu-level-2,\r
.menu-stage.compact .menu-level-3 {\r
  min-width: 0;\r
}\r
.menu-stage.compact button {\r
  padding: 5px 8px;\r
}\r
.menu-level-2 {\r
  min-width: 112px;\r
  width: max-content;\r
  animation: submenu-in 90ms ease-out;\r
}\r
.menu-level-3 {\r
  min-width: 126px;\r
  width: max-content;\r
  animation: submenu-in 90ms ease-out;\r
}\r
:root[data-expand="right"] .menu-root { left: 5px; }\r
:root[data-expand="right"] .menu-level-2 { left: var(--level-2-offset); }\r
:root[data-expand="right"] .menu-level-3 { left: var(--level-3-offset); }\r
\r
:root[data-expand="left"] .menu-root { right: 5px; }\r
:root[data-expand="left"] .menu-level-2 { right: var(--level-2-offset); }\r
:root[data-expand="left"] .menu-level-3 { right: var(--level-3-offset); }\r
\r
/* Invisible hover bridge across the 4px gap between parent and child panels. */\r
.menu-level-2::before,\r
.menu-level-3::before {\r
  content: "";\r
  position: absolute;\r
  top: -6px;\r
  bottom: -6px;\r
  width: 10px;\r
}\r
:root[data-expand="right"] .menu-level-2::before,\r
:root[data-expand="right"] .menu-level-3::before {\r
  left: -9px;\r
}\r
:root[data-expand="left"] .menu-level-2::before,\r
:root[data-expand="left"] .menu-level-3::before {\r
  right: -9px;\r
}\r
\r
@keyframes submenu-in {\r
  from {\r
    opacity: 0;\r
    transform: translateX(var(--submenu-slide));\r
  }\r
  to {\r
    opacity: 1;\r
    transform: translateX(0);\r
  }\r
}\r
\r
button {\r
  display: flex;\r
  align-items: center;\r
  width: 100%;\r
  min-height: 28px;\r
  border: 0;\r
  border-radius: 6px;\r
  padding: 5px 11px;\r
  color: inherit;\r
  font: inherit;\r
  text-align: left;\r
  white-space: nowrap;\r
  background: transparent;\r
  cursor: pointer;\r
  transition: background-color 120ms ease, color 120ms ease;\r
}\r
button.has-submenu {\r
  justify-content: space-between;\r
  gap: 8px;\r
}\r
.submenu-arrow {\r
  font-size: 11px;\r
  line-height: 1;\r
  opacity: 0.72;\r
}\r
:root[data-expand="left"] .submenu-arrow {\r
  transform: scaleX(-1);\r
}\r
button:hover,\r
button:focus-visible,\r
button:active,\r
button[aria-expanded="true"] {\r
  background: var(--menu-hover-bg);\r
  color: var(--menu-hover-text);\r
  outline: none;\r
}\r
button:active {\r
  background: var(--menu-active-bg);\r
}\r
hr {\r
  margin: 4px 6px;\r
  height: 1px;\r
  border: 0;\r
  background: var(--menu-divider);\r
}\r
`,(document.head||document.documentElement).appendChild(t)}}})();var M=window.__TAURI__;var b=document.querySelector("#menu-stage"),W=document.querySelector("#menu-root"),m=document.querySelector("#interact-trigger"),w=document.querySelector("#submenu-interact"),p=document.querySelector("#submenu-custom-interact"),F=document.querySelector("#switch-character"),$=document.querySelector("#pause"),H=document.querySelector("#exclusive-interact"),E=[...w.querySelectorAll("[data-category]")],g=new Map;for(let e of document.querySelectorAll("[data-category-panel]")){let t=e.dataset.categoryPanel;t&&g.set(t,e)}var i=5,v=4,te=5,ne=140,re=90,U=!1,c=null,k=!1,T=!0,j=0,h,d,S=null,_=!1,I={rootWidth:170,level2Width:112,level3Width:126,width:426,height:234};function z(){window.clearTimeout(h),h=void 0,window.clearTimeout(d),d=void 0}function L(e){return[...e.querySelectorAll('[role="menuitem"]')].filter(t=>!t.hidden)}function V(){return k?p:w}function P(e,t=!0){let r=e.hidden,n=e.style.maxHeight,o=e.style.overflowY;t&&(e.style.maxHeight="none",e.style.overflowY="visible"),r&&(e.hidden=!1);let l=e.getBoundingClientRect(),u=Math.ceil(Math.max(e.offsetWidth,l.width)),a=Math.ceil(Math.max(e.offsetHeight,l.height));return r&&(e.hidden=!0),t&&(e.style.maxHeight=n,e.style.overflowY=o),{width:u,height:a}}function X(e=!0){let t=P(W,e);if(!T)return{rootWidth:t.width,level2Width:0,level3Width:0,width:i*2+t.width,height:i*2+t.height};if(k){let a=P(p,e);return{rootWidth:t.width,level2Width:a.width,level3Width:0,width:i*2+t.width+v+a.width,height:i*2+Math.max(t.height,a.height)}}let r=P(w,e),n=0,o=0;for(let a of g.values()){let s=P(a,e);s.width>n&&(n=s.width),s.height>o&&(o=s.height)}let l=i*2+t.width+v+r.width+v+n,u=i*2+Math.max(t.height,r.height,o);return{rootWidth:t.width,level2Width:r.width,level3Width:n,width:l,height:u}}function C(e=I){let t=window.innerWidth||e.width,r=t>0&&t<e.width;b.classList.toggle("compact",r);let n=P(W,!1).width,o=r?X(!1):{...e,rootWidth:Math.max(e.rootWidth,n)},l=c?P(g.get(c),!1).width:o.level3Width,u=i+o.rootWidth+v,a=u+o.level2Width+v,s=Math.min(u,Math.max(i,t-i-o.level2Width)),f=Math.min(a,Math.max(i,t-i-l));c&&s+o.level2Width+v>f&&(s=Math.max(i,f-v-o.level2Width),f=Math.max(s+o.level2Width+v,f),f=Math.min(f,Math.max(i,t-i-l))),b.style.setProperty("--level-2-offset",`${Math.round(s)}px`),b.style.setProperty("--level-3-offset",`${Math.round(f)}px`)}function G(){return b.classList.contains("compact")&&b.classList.remove("compact"),I=X(),C(I),I}function A(e,t){let r=b.getBoundingClientRect(),n=t.getBoundingClientRect(),o=window.innerHeight>0?Math.min(r.height,window.innerHeight):r.height,l=Math.max(1,o-i*2);e.classList.remove("is-scrollable");let u=e.offsetHeight,a=u>l;e.classList.toggle("is-scrollable",a);let s=a?l:u,f=Math.max(i,o-i-s),Z=n.top-r.top-te,ee=Math.min(f,Math.max(i,Z));e.style.top=`${Math.round(ee)}px`}function oe(){C();let e=V();if(e.hidden||A(e,m),c){let t=E.find(n=>n.dataset.category===c),r=g.get(c);t&&r&&!r.hidden&&A(r,t)}}function R(){window.clearTimeout(d),d=void 0,c=null;for(let e of E)e.setAttribute("aria-expanded","false");for(let e of g.values())e.hidden=!0,e.classList.remove("is-scrollable");C()}function y(){z(),R(),w.hidden=!0,p.hidden=!0,m.setAttribute("aria-expanded","false")}function D(){if(!T)return;z();let e=V();e.hidden&&(C(),e.hidden=!1,m.setAttribute("aria-expanded","true"),A(e,m))}function q(e){if(D(),window.clearTimeout(d),d=void 0,c===e)return;R();let t=E.find(n=>n.dataset.category===e),r=g.get(e);!t||!r||(c=e,C(),t.setAttribute("aria-expanded","true"),r.hidden=!1,A(r,t))}function ae(){w.hidden&&p.hidden||(window.clearTimeout(h),h=window.setTimeout(y,ne))}function ie(e){if(window.clearTimeout(h),h=void 0,!c){q(e);return}if(c===e){window.clearTimeout(d),d=void 0;return}window.clearTimeout(d),d=window.setTimeout(()=>{d=void 0,q(e)},re)}function Q(e){document.documentElement.dataset.character=e,document.documentElement.dataset.theme=e==="\u5E03\u5E03"?"cool":"warm",F.textContent=e==="\u5E03\u5E03"?"\u8BA9\u4E00\u4E8C\u4EA4\u73ED":"\u8BA9\u5E03\u5E03\u4EA4\u73ED",e==="\u5E03\u5E03"?(H.textContent="\u62A0\u9F3B\u5C4E",H.dataset.interact="nosePick"):(H.textContent="\u8865\u5986",H.dataset.interact="makeup")}function se(e){if(j=e.selectionVersion??0,e.isBuiltin!==!1){k=!1,T=!0,m.hidden=!1,Q(e.character),e.switchLabel&&(F.textContent=e.switchLabel),e.theme&&(document.documentElement.dataset.theme=e.theme);return}delete document.documentElement.dataset.character,document.documentElement.dataset.theme=e.theme==="cool"?"cool":"warm",F.textContent=e.switchLabel||"\u5207\u6362\u642D\u6863";let r=e.menuActions??[];k=!0,T=r.length>0,m.hidden=!T,y(),p.replaceChildren();for(let n of r){let o=document.createElement("button");o.type="button",o.setAttribute("role","menuitem"),o.textContent=n.label,o.addEventListener("click",()=>{x({interactAction:{actionId:n.id,selectionVersion:j}})}),p.append(o)}}function O(e){U=e,document.documentElement.dataset.expand=e?"left":"right"}var B=!1;async function ce(e,t){let r=window.innerWidth,n=window.innerHeight;if(!(r>0&&n>0)||r>=e.width&&r-e.width<=2&&n>=e.height&&n-e.height<=2)return!1;let o=await M.core.invoke("fit_pet_menu",{width:e.width,height:e.height,rootWidth:e.rootWidth+i*2,viewportWidth:r,viewportHeight:n,layoutSeq:t});return O(o),C(e),!0}async function N(){let e=await M.core.invoke("pet_menu_state"),{paused:t,expandLeft:r,layoutSeq:n=0}=e;se(e),r!==void 0&&O(r),$.textContent=t?"\u6062\u590D\u952E\u9F20\u54CD\u5E94":"\u6682\u505C\u952E\u9F20\u54CD\u5E94",$.dataset.action=t?"resume":"pause";let o=G();return ce(o,n)}function Y(){return M?S?(_=!0,S):(S=(async()=>{try{let e=await N();for(;_;)_=!1,e&&await new Promise(t=>window.requestAnimationFrame(()=>t())),e=await N()}finally{S=null,b.style.visibility=""}})(),S):(G(),b.style.visibility="",Promise.resolve())}function J(){B=!1,y(),Y().then(()=>{!B&&document.hasFocus()&&document.activeElement===document.body&&L(W)[0]?.focus({preventScroll:!0})}).catch(console.error)}function x(e){B||(B=!0,y(),M?.core.invoke("close_pet_menu",{action:e??null}).catch(console.error))}for(let e of W.querySelectorAll('[role="menuitem"]'))e===m?(e.addEventListener("pointerenter",()=>D()),e.addEventListener("click",t=>{D(),t.detail===0&&L(V())[0]?.focus()})):(e.addEventListener("pointerenter",()=>ae()),e.addEventListener("click",()=>x(e.dataset.action)));w.addEventListener("pointerenter",()=>{window.clearTimeout(h),h=void 0});p.addEventListener("pointerenter",()=>{window.clearTimeout(h),h=void 0});for(let e of E){let t=e.dataset.category;t&&(e.addEventListener("pointerenter",()=>ie(t)),e.addEventListener("click",r=>{if(q(t),r.detail===0){let n=g.get(t);n&&L(n)[0]?.focus()}}))}for(let e of g.values()){e.addEventListener("pointerenter",()=>{z()});for(let t of e.querySelectorAll('[role="menuitem"]'))t.addEventListener("click",()=>{t.dataset.interact&&x({interact:t.dataset.interact})})}document.addEventListener("pointerdown",e=>{(!(e.target instanceof Element)||!e.target.closest('[role="menu"]'))&&x()});document.addEventListener("keydown",e=>{let t=document.activeElement instanceof HTMLButtonElement?document.activeElement:null,r=t?.closest('[role="menu"]')??W,n=L(r),o=t?n.indexOf(t):-1,l=U?"ArrowLeft":"ArrowRight",u=U?"ArrowRight":"ArrowLeft";switch(e.key){case"Tab":e.preventDefault(),x();return;case"Escape":if(e.preventDefault(),r.dataset.categoryPanel){let a=E.find(s=>s.dataset.category===c);R(),a?.focus()}else r===w||r===p?(y(),m.focus()):x();return;case l:if(t===m){e.preventDefault(),D(),L(V())[0]?.focus();return}if(t?.dataset.category){let a=t.dataset.category;e.preventDefault(),q(a);let s=g.get(a);s&&L(s)[0]?.focus();return}return;case u:if(r.dataset.categoryPanel){let a=E.find(s=>s.dataset.category===c);e.preventDefault(),R(),a?.focus();return}if(r===w||r===p){e.preventDefault(),y(),m.focus();return}return;case"Home":if(!n.length)return;e.preventDefault(),n[0].focus(),n[0].scrollIntoView({block:"nearest"});return;case"End":if(!n.length)return;e.preventDefault(),n[n.length-1].focus(),n[n.length-1].scrollIntoView({block:"nearest"});return;case"ArrowDown":if(!n.length)return;e.preventDefault();{let a=n[(o+1)%n.length];a.focus(),a.scrollIntoView({block:"nearest"})}return;case"ArrowUp":if(!n.length)return;e.preventDefault();{let a=n[(o-1+n.length)%n.length];a.focus(),a.scrollIntoView({block:"nearest"})}return;default:return}});document.addEventListener("contextmenu",e=>{e.preventDefault(),(!(e.target instanceof Element)||!e.target.closest('[role="menu"]'))&&x()});var K=M?.window.getCurrentWindow();K?.listen("pet-preferences",({payload:e})=>{k||Q(e.character)}).catch(console.error);K?.listen("pet-character-selection",()=>{Y().catch(console.error)}).catch(console.error);K?.listen("pet-menu-layout",({payload:e})=>{O(e)}).catch(console.error);window.addEventListener("resize",oe);window.addEventListener("focus",J);window.addEventListener("blur",y);document.hasFocus()?J():Y().catch(console.error);})();
