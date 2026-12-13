'use strict';

const { svg } = require('../renderer/openbot-brand');

const publicBrand = `<div class="bs-public-brand">
  <span class="bs-public-brand-mark">${svg('current')}</span>
  <span>Bot Studio</span>
</div>`;

const publicBrandCss = `
  :root{--bs-public-ink:#193f2a;--bs-public-stamp:#e8efd8;--bs-public-accent:#28573c}
  @media(prefers-color-scheme:dark){
    :root{--bs-public-ink:#dcecc9;--bs-public-stamp:#283c2f;--bs-public-accent:#b9d9aa}
  }
  .bs-public-brand{display:flex;align-items:center;gap:.55rem;color:var(--bs-public-ink);
    font:650 .875rem/1.15 system-ui,sans-serif;letter-spacing:-.015em}
  .bs-public-brand-mark{display:inline-grid;place-items:center;flex:none;
    width:2rem;height:2rem;background:var(--bs-public-stamp);border-radius:.55rem}
  .bs-public-brand-mark svg{display:block;width:1.35rem;height:auto}
`;

module.exports = { publicBrand, publicBrandCss };
