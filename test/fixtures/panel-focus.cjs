'use strict';

// Runs as a Playwright locator.evaluate callback in Chromium and Electron.
// Check the passive surface, not the individual keyboard action outlines.
function panelFocus(el) {
  const style=getComputedStyle(el), mark=getComputedStyle(el,'::before');
  const colored=value=>value!=='transparent'&&!/rgba\(.+,\s*0\)$/.test(value);
  const sides=['Top','Right','Bottom','Left'].filter(side=>
    parseFloat(style['border'+side+'Width'])&&colored(style['border'+side+'Color']));
  const frame=!!parseFloat(style.outlineWidth)&&style.outlineStyle!=='none'&&colored(style.outlineColor);
  const local=mark.content!=='none'&&mark.content!=='normal'&&mark.pointerEvents==='none'&&
    mark.position==='absolute'&&mark.visibility==='visible'&&mark.display!=='none'&&
    parseFloat(mark.inlineSize)>=2&&parseFloat(mark.inlineSize)<=6&&parseFloat(mark.blockSize)>=14&&
    colored(mark.backgroundColor)&&mark.backgroundColor!==style.backgroundColor;
  return {frame,sides,local,focused:document.activeElement===el,
    keyboard:el.matches(':focus-visible'),hover:el.matches(':hover'),
    forced:matchMedia('(forced-colors:active)').matches};
}
module.exports={panelFocus};
