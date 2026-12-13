'use strict';
// Supplement axe's incomplete results for text over flat backgrounds. Raw axe
// findings are preserved. Don't guess a ratio for arbitrary artwork or effects.
const path = require('node:path');
async function auditIncompleteContrast(page, result, dir, name) {
  const findings = result.incomplete.filter(rule => rule.id === 'color-contrast')
    .flatMap(rule => rule.nodes);
  const probes = [];
  for (const {target} of findings) {
    if (target.length !== 1 || typeof target[0] !== 'string') {
      probes.push({target,reason:'manual inspection required for nested documents'});
      continue;
    }
    const el = page.locator(target[0]);
    if (await el.count() !== 1) {
      probes.push({target,reason:'no unique target'});
      continue;
    }
    const position = await el.evaluateHandle(node => {
      const list = [];
      for (let p=node; p; p=p.parentElement) {
        if (p.scrollHeight>p.clientHeight || p.scrollWidth>p.clientWidth)
          list.push([p,p.scrollTop,p.scrollLeft]);
      }
      return list;
    });
    try {
      const sample = await el.evaluate(async node => {
        node.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        const css = getComputedStyle(node), rect = node.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
        const details = {
          enabled:!node.matches(':disabled,[aria-disabled="true"]'),
          hit:node.contains(top),
          size:[rect.width,rect.height],
          foreground:css.color,
          layers:[]
        };
        // Chromium resolves sRGB CSS colors to rgb(a). Unknown color spaces
        // are never coerced to white or black.
        const rgb = value => {
          if (!/^rgba?\([\d., ]+\)$/.test(value)) return null;
          const [r,g,b,a=1] = value.slice(value.indexOf('(')+1,-1).split(',').map(Number);
          return [r,g,b,a];
        };
        const composite = (front,back) => {
          const alpha = front[3]+back[3]*(1-front[3]);
          return [0,1,2].map(i => alpha ?
            (front[i]*front[3]+back[i]*back[3]*(1-front[3]))/alpha : 0).concat(alpha);
        };
        const light = color => {
          const [r,g,b] = color.slice(0,3).map(n=>n/255)
            .map(n=>n<=.04045 ? n/12.92 : ((n+.055)/1.055)**2.4);
          return .2126*r+.7152*g+.0722*b;
        };
        let bg = [0,0,0,0];
        for (let cur=node; cur; cur=cur.parentElement) {
          const s = getComputedStyle(cur);
          if (s.opacity!=='1' || s.filter!=='none' || s.mixBlendMode!=='normal')
            return {...details,reason:'opacity, filter or blend mode'};
          if (bg[3]===1) continue;
          if (s.backgroundImage!=='none') {
            // The inspector, native voice and global settings use different
            // icon sizes. Require the entire image to fit in the padding.
            const size = s.backgroundSize.match(/^(\d+)px (\d+)px$/);
            const inset = s.backgroundPositionX.match(/^calc\(100% - (\d+)px\)$/);
            const isArrow = cur===node && node.tagName==='SELECT' &&
              /^url\("data:image\/svg\+xml,[^"]+"\)$/.test(s.backgroundImage) &&
              s.backgroundRepeat==='no-repeat' && s.backgroundOrigin==='padding-box' &&
              !!size && !!inset && parseFloat(s.paddingRight)>=Number(size[1])+Number(inset[1]);
            details.decoration = {isArrow,position:s.backgroundPositionX,size:s.backgroundSize,
              padding:s.paddingRight};
            if (!isArrow) return {...details,reason:'background requires manual inspection'};
          }
          const layer = rgb(s.backgroundColor);
          if (!layer) return {...details,reason:'unsupported background color space'};
          details.layers.push([cur.id||cur.tagName,s.backgroundColor]);
          bg = composite(bg,layer);
        }
        const text = rgb(css.color);
        if (!text || bg[3]!==1) return {...details,reason:'unsupported foreground or translucent canvas'};
        const fg = composite(text,bg);
        const [a,b] = [light(fg),light(bg)].sort((a,b)=>b-a);
        return {...details,bg,fg,ratio:(a+.05)/(b+.05)};
      });
      const evidence = name+'.contrast-'+(probes.length+1)+'.png';
      await page.screenshot({path:path.join(dir,evidence),animations:'disabled'});
      probes.push({target,...sample,evidence});
    } finally {
      await position.evaluate(list => {
        for (const [p,top,left] of list) p.scrollTo({top,left,behavior:'instant'});
      });
      await position.dispose();
    }
  }
  return probes;
}
module.exports = {auditIncompleteContrast};
