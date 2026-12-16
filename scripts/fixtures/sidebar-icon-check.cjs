// Runs in Chromium. Exercise the sidebar's mask sampling, not just an <img> on a dark page.
module.exports = async function checkSidebarIcons(icons) {
  const image = async src => { const i = new Image(); i.src = src; await i.decode(); return i; };
  const canvas = n => { const c = document.createElement("canvas"); c.width = c.height = n; return c; };
  const luminance = rgb => Array.from(rgb.slice(0,3), v => v/255)
    .map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4)
    .reduce((n,v,i) => n + v*[.2126,.7152,.0722][i], 0);
  const output = document.createElement("div");
  output.style.cssText = "position:fixed;inset:0;display:grid;grid-template-rows:1fr 1fr;font:13px 'Segoe UI',sans-serif";
  const states = {light:[["#f7f7f7","#565656"],["#e9e9e9","#212121"]], dark:[["#1e242e","#b4bcc9"],["#2c323e","#f1f3f5"]]};
  const ratios = [];
  let firstAlpha;
  for (const {src,theme} of icons) {
    const original = await image(src), pigment = theme === "dark" ? 255 : 0;
    for (const size of [original.naturalWidth,64]) {
      const ctx = canvas(size).getContext("2d"); ctx.drawImage(original,0,0,size,size);
      const {data} = ctx.getImageData(0,0,size,size), alpha = [];
      for (let i=0;i<data.length;i+=4) {
        const a = data[i+3]; alpha.push(a);
        if (a && (data[i] !== pigment || data[i+1] !== pigment || data[i+2] !== pigment))
          throw Error(theme+" sidebar PNG has non-mask-safe RGB at "+size+"px: "+[...data.slice(i,i+4)]);
      }
      if (alpha[0] || !alpha.includes(255) || !alpha.some(v => v>0 && v<255)) throw Error("Missing transparent antialiased silhouette");
      if (size === 64) {
        if (firstAlpha && alpha.some((v,i) => v !== firstAlpha[i])) throw Error("Light and dark silhouettes differ");
        firstAlpha = alpha;
      }
    }
    const row = document.createElement("div"), title = document.createElement("strong");
    row.style.cssText = "display:flex;align-items:center;gap:15px;padding:0 20px;background:"+states[theme][0][0]+";color:"+states[theme][0][1];
    title.textContent = theme === "dark" ? "深色侧栏" : "浅色侧栏"; row.append(title);
    for (const [index,[bg,fg]] of states[theme].entries()) {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96" color="'+fg+'"><defs><mask id="m" style="mask-type:alpha"><image width="96" height="96" href="'+src+'"/></mask></defs><rect width="96" height="96" fill="currentColor" mask="url(#m)"/></svg>';
      const mask = await image("data:image/svg+xml,"+encodeURIComponent(svg));
      const group = document.createElement("div");
      group.style.cssText = "display:flex;align-items:center;justify-content:space-around;gap:7px;flex:1;padding:7px;border-radius:7px;color:"+fg+";background:"+bg;
      const label=document.createElement("span"); label.textContent=index?"选中":"默认";group.append(label);
      for (const size of [16,20,32]) {
        const c=canvas(size), ctx=c.getContext("2d");
        for (const artwork of [original, mask]) {
          ctx.fillStyle=bg;ctx.fillRect(0,0,size,size);ctx.drawImage(artwork,0,0,size,size);
          const background=luminance(ctx.getImageData(0,0,1,1).data);
          const ink=luminance(ctx.getImageData(Math.floor(size/2),Math.floor(size/4),1,1).data);
          ratios.push((Math.max(ink,background)+.05)/(Math.min(ink,background)+.05));
        }
        group.append(c);
      }
      row.append(group);
    }
    output.append(row);
  }
  document.body.append(output);
  return {checks:ratios.length, minContrast:Math.min(...ratios)};
};
