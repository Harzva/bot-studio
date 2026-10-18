(function(root){
  'use strict';

  /*
   * OpenBot avatar family
   *
   * The family is deliberately geometry-first: every face has an open O-shaped
   * mouth or lens, but each silhouette carries the personality at 32px.  The
   * renderer owns no state; the bot's avatar id is the only thing persisted by
   * the host UI.
   */
  var IDS = ['orbit', 'sprout', 'pebble', 'wink', 'luma', 'nook'];
  var META = {
    orbit:  { name:'环环', desc:'开口 O · 耳环轨道', tone:'#7aa2f7' },
    sprout: { name:'芽芽', desc:'小芽角 · 软软的开口', tone:'#84c79a' },
    pebble: { name:'石仔', desc:'圆石轮廓 · 稳稳的 O', tone:'#e0ad76' },
    wink:   { name:'眨眨', desc:'单眼眨 · 俏皮开口', tone:'#e39ab6' },
    luma:   { name:'露露', desc:'月牙尾 · 小小光点', tone:'#d2b57a' },
    nook:   { name:'角角', desc:'方角耳 · 安静小窝', tone:'#a7a0d8' }
  };

  var SVG = {
    orbit: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-shadow" d="M12.3 28.1c0-8.5 5.1-14.6 12.1-14.6s12.1 6.1 12.1 14.6c0 6.8-5.1 11.4-12.1 11.4s-12.1-4.6-12.1-11.4Z"/>'
      + '<path class="ob-ring" d="M9.2 24.2c.6-8.4 7.3-14.9 15.4-14.9 4.1 0 7.8 1.6 10.6 4.2"/>'
      + '<path class="ob-ring ob-ring-open" d="M37.1 19.1c1.2 2.2 1.9 4.7 1.9 7.3 0 3.3-1 6.3-2.7 8.8"/>'
      + '<path class="ob-ear" d="M35.5 12.1c1.6-2.2 4.8-2.5 6.3-.7 1.2 1.5.6 3.9-1.2 5.1-1.1.7-2.5.8-3.6.2"/>'
      + '<circle class="ob-eye ob-eye-a" cx="20.2" cy="24.5" r="1.25"/><circle class="ob-eye" cx="28" cy="24.5" r="1.25"/>'
      + '<path class="ob-mouth" d="M21.4 30.2c1.7 1.5 3.7 1.5 5.4 0"/>'
      + '</svg>',
    sprout: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-sprout-leaf" d="M21.4 13.1c-3.4-3-7.2-2.7-9.6-.2 2.8 2.9 6 3.8 9.6 2.1"/>'
      + '<path class="ob-sprout-leaf ob-sprout-leaf-b" d="M25.2 13c2.5-4 6.1-4.9 9-3.1-1.9 3.7-5.1 5.5-8.9 4.6"/>'
      + '<path class="ob-shadow" d="M12.2 27.9c0-8.2 5.3-13.2 12-13.2s12 5 12 13.2c0 7.2-4.8 11.7-12 11.7s-12-4.5-12-11.7Z"/>'
      + '<path class="ob-cheek" d="M14 29.3c1.1 1 2.2 1.5 3.4 1.6"/><path class="ob-cheek" d="M31.1 30.9c1.2-.1 2.3-.6 3.4-1.6"/>'
      + '<circle class="ob-eye ob-eye-a" cx="20.2" cy="25.5" r="1.25"/><circle class="ob-eye" cx="27.9" cy="25.5" r="1.25"/>'
      + '<path class="ob-mouth" d="M21.2 30.8c1.7 1.3 3.8 1.3 5.5 0"/>'
      + '</svg>',
    pebble: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-shadow" d="M9.8 29.3c0-7.8 5.1-12.8 13.1-12.8 8.5 0 14.9 4.7 14.9 12.3 0 6-5.5 9.7-14.4 9.7-8.6 0-13.6-3-13.6-9.2Z"/>'
      + '<path class="ob-stone-notch" d="M13.8 22.8c3.6-3.8 7.7-5.4 12.6-4.4"/>'
      + '<path class="ob-stone-notch ob-stone-notch-b" d="M31.6 20.2c2.3 1.7 3.8 4 4.2 6.5"/>'
      + '<circle class="ob-eye ob-eye-a" cx="19.4" cy="27" r="1.25"/><circle class="ob-eye" cx="27.3" cy="27" r="1.25"/>'
      + '<path class="ob-mouth ob-mouth-wide" d="M20.5 32c2.1 1.4 4.1 1.4 6.2 0"/>'
      + '<path class="ob-foot" d="M16.6 38.1v1.6M31.3 38.1v1.6"/>'
      + '</svg>',
    wink: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-shadow" d="M11.2 26.3c0-7.8 5.4-12.8 13.1-12.8s13.4 5.2 13.4 12.8c0 7.4-5 12.4-13.4 12.4-7.9 0-13.1-4.6-13.1-12.4Z"/>'
      + '<path class="ob-wink-line" d="M18.2 25.1c1.5 1.2 3 1.2 4.5 0"/>'
      + '<circle class="ob-eye ob-eye-wink" cx="29.2" cy="25.1" r="1.45"/>'
      + '<path class="ob-mouth ob-mouth-open" d="M20.7 30.2c2.1 2.5 5.1 2.5 7.2 0"/>'
      + '<path class="ob-spark" d="M35.9 17.2v-2.5M38.1 19.4h2.5"/>'
      + '</svg>',
    luma: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-shadow" d="M13.4 27.1c0-7.4 4.9-12.9 12.2-12.9 6.9 0 11.4 5.2 11.4 12.7 0 7.5-4.5 11.9-11.4 11.9-7.3 0-12.2-4.6-12.2-11.7Z"/>'
      + '<path class="ob-luma-tail" d="M35.8 23c4.8.5 6.6 3.2 5.3 5.4-1 1.8-3.6 2.3-6.3 1.1"/>'
      + '<path class="ob-luma-spot" d="M18.4 18.7c.7-1.1 1.5-1.8 2.5-2.3"/>'
      + '<circle class="ob-eye ob-eye-a" cx="20.8" cy="26.1" r="1.2"/><circle class="ob-eye" cx="28.2" cy="26.1" r="1.2"/>'
      + '<path class="ob-mouth" d="M21.6 31.1c1.6 1.2 3.8 1.2 5.4 0"/>'
      + '</svg>',
    nook: '<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'
      + '<path class="ob-nook-ear" d="M14.7 17.3 12 12.1c-.8-1.5.7-3 2.2-2.1l5.1 2.8M33.3 17.3l2.7-5.2c.8-1.5-.7-3-2.2-2.1l-5.1 2.8"/>'
      + '<path class="ob-shadow ob-nook-body" d="M12.1 20.3c0-3.5 2.8-6.3 6.3-6.3h11.2c3.5 0 6.3 2.8 6.3 6.3v12.5c0 4.1-3.3 7.4-7.4 7.4H19.5c-4.1 0-7.4-3.3-7.4-7.4Z"/>'
      + '<path class="ob-nook-door" d="M20.1 29.6c0-2.7 1.8-4.8 4-4.8s4 2.1 4 4.8v4.6h-8Z"/>'
      + '<circle class="ob-eye ob-eye-a" cx="19.7" cy="22.9" r="1.15"/><circle class="ob-eye" cx="28.3" cy="22.9" r="1.15"/>'
      + '<path class="ob-knob" d="M26 31.5h.1"/>'
      + '</svg>'
  };

  function normalize(id){
    return IDS.indexOf(id) >= 0 ? id : 'orbit';
  }

  function defaultForIndex(index){
    var n = Number(index);
    if (!isFinite(n) || n < 0) n = 0;
    return IDS[Math.floor(n) % IDS.length];
  }

  function defaultForId(value){
    var text = String(value || '');
    if (!text) return 'orbit';
    var hash = 7;
    for (var i=0;i<text.length;i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return IDS[hash % IDS.length];
  }

  function safeTone(value, id){
    var fallback = META[normalize(id)].tone;
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : fallback;
  }

  function markup(id, tone, opts){
    opts = opts || {};
    var key = normalize(id);
    var meta = META[key];
    var size = opts.size || 'list';
    var classes = 'avatar ob-avatar ob-avatar--' + key + ' ob-avatar--' + size;
    if (opts.active) classes += ' is-selected';
    return '<span class="' + classes + '" data-avatar="' + key + '" style="--ob-accent:' + safeTone(tone, key) + '" aria-hidden="true">' + SVG[key] + '</span>';
  }

  function picker(current, tone){
    var selected = normalize(current);
    return IDS.map(function(id){
      var meta = META[id];
      var pressed = id === selected;
      return '<button type="button" class="avatar-option' + (pressed ? ' selected' : '') + '" data-avatar="' + id + '" style="--ob-accent:' + safeTone(tone, id) + '" aria-label="选择' + meta.name + '：' + meta.desc + '" aria-pressed="' + pressed + '" title="' + meta.name + ' · ' + meta.desc + '">'
        + markup(id, tone, { size:'picker', active:pressed })
        + '<span class="avatar-option-name">' + meta.name + '</span>'
        + '</button>';
    }).join('');
  }

  root.OpenBotAvatars = {
    ids: IDS.slice(),
    meta: META,
    normalize: normalize,
    defaultForIndex: defaultForIndex,
    defaultForId: defaultForId,
    label: function(id){ return META[normalize(id)].name; },
    markup: markup,
    picker: picker
  };
})(window);
