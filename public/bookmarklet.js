(function(){
  const old=document.getElementById("turtle-browser-panel");
  if(old){old.remove();return;}
  const panel=document.createElement("section");
  panel.id="turtle-browser-panel";
  panel.style.cssText="position:fixed;z-index:2147483647;inset:3vh 3vw;width:94vw;height:94vh;max-width:900px;margin:auto;background:#101827;color:#fff;border:1px solid #52627a;border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 40px #0009;font:15px -apple-system,BlinkMacSystemFont,sans-serif";
  const bar=document.createElement("div");
  bar.style.cssText="display:flex;gap:7px;align-items:center;padding:10px;background:#172438";
  const title=document.createElement("b");title.textContent="🐢 Turtle Browser";title.style.whiteSpace="nowrap";
  const input=document.createElement("input");input.placeholder="Enter a website URL (https://...)";input.setAttribute("aria-label","Website URL");input.style.cssText="min-width:0;flex:1;padding:10px;border-radius:9px;border:1px solid #52627a;background:#26364b;color:white;font-size:16px";
  const go=document.createElement("button");go.textContent="Go";go.style.cssText="padding:10px 14px;border:0;border-radius:9px;background:#69d3a2;color:#102018;font-weight:bold";
  const close=document.createElement("button");close.textContent="✕";close.setAttribute("aria-label","Close");close.style.cssText="padding:10px;border:0;border-radius:9px;background:#29384d;color:white";
  bar.append(title,input,go,close);
  const note=document.createElement("div");note.textContent="Enter a full website address. Some sites block being displayed inside another page; Turtle Browser does not proxy or bypass those restrictions.";note.style.cssText="padding:7px 11px;background:#202f43;color:#c5d3e5;font-size:12px";
  const frame=document.createElement("iframe");frame.title="Turtle Browser website view";frame.style.cssText="border:0;flex:1;width:100%;background:white";frame.referrerPolicy="strict-origin-when-cross-origin";
  const footer=document.createElement("div");footer.textContent="Powered by your Turtle Browser server • Sites that prohibit embedding may not load here.";footer.style.cssText="padding:7px 10px;background:#172438;color:#9eacc0;font-size:11px";
  function navigate(){let raw=input.value.trim();if(!raw)return;let url;try{url=new URL(/^https?:\/\//i.test(raw)?raw:"https://"+raw);if(!["http:","https:"].includes(url.protocol))throw new Error();}catch(_){note.textContent="Please enter a valid website address, such as https://example.com";return;}frame.src=url.href;note.textContent="Loading "+url.hostname+" — if the site blocks embedding, it must be opened directly in Safari."; }
  go.onclick=navigate;input.addEventListener("keydown",e=>{if(e.key==="Enter")navigate();});close.onclick=()=>panel.remove();
  panel.append(bar,note,frame,footer);document.documentElement.appendChild(panel);
})();