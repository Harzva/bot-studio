/* OpenBot product identity: the selected OB ligature. Bot characters stay separate. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotBrand = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  var viewBox = '100 300 1050 660';
  var color = '#075BFF';
  // One outline with three transparent counters, independent of fonts and backgrounds.
  var path = 'M434 336C496 336 549 356 595 383C616 397 635 399 653 380C678 352 695 339 741 339H902C993 339 1058 387 1058 482C1058 523 1036 547 1007 587C1071 630 1111 720 1111 759C1111 852 1044 914 946 914H809C730 914 683 909 649 879C632 862 614 844 590 861C543 894 490 918 434 918C273 918 146 787 146 627C146 466 274 336 434 336Z '
    + 'M558 629A126 121 0 1 1 306 629A126 121 0 1 1 558 629Z '
    + 'M808 451H847C881 451 906 475 906 509C906 544 883 568 847 568H808C775 568 750 544 750 509C750 476 775 451 808 451Z '
    + 'M802 655H901C941 655 972 687 972 726C972 766 940 797 901 797H802C762 797 732 766 732 726C732 687 763 655 802 655Z';
  var colors = { blue: color, white: '#FFFFFF', ink: '#24262B', current: 'currentColor' };
  function shape(variant) {
    return '<path fill="' + (colors[variant] || color) + '" fill-rule="evenodd" d="' + path + '"/>';
  }
  // Product-only motion detail. The static mark and application icon deliberately
  // omit this group so exported artwork stays deterministic and legible.
  function eyes(variant) {
    var dot = '#18181B';
    return '<g class="ob-brand-eyes" data-ob-brand-eyes="true" aria-hidden="true">'
      + '<path class="ob-brand-eye-backing" d="M808 451H847C881 451 906 475 906 509C906 544 883 568 847 568H808C775 568 750 544 750 509C750 476 775 451 808 451Z" fill="transparent"/>'
      + '<path class="ob-brand-eye-backing" d="M802 655H901C941 655 972 687 972 726C972 766 940 797 901 797H802C762 797 732 766 732 726C732 687 763 655 802 655Z" fill="transparent"/>'
      + '<circle class="ob-brand-eye" data-ob-brand-eye="upper" cx="828" cy="509" r="16" fill="' + dot + '"/>'
      + '<circle class="ob-brand-eye" data-ob-brand-eye="lower" cx="852" cy="726" r="16" fill="' + dot + '"/>'
      + '</g>';
  }
  function svg(variant, decorative, withEyes) {
    var includeEyes = withEyes === true && decorative !== false;
    return '<svg xmlns="http://www.w3.org/2000/svg" class="ob-icon ob-brand-mark" data-ob-icon="openbot"' + (includeEyes ? ' data-ob-brand-eyes="true"' : '') + ' viewBox="' + viewBox + '" width="1050" height="660" '
      + (decorative === false ? 'role="img" aria-label="OpenBot"><title>OpenBot</title>' : 'aria-hidden="true" focusable="false">')
      + shape(variant) + (includeEyes ? eyes(variant) : '') + '</svg>';
  }
  function iconSvg() {
    return '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-label="OpenBot"><title>OpenBot</title>'
      + '<rect x="96" y="96" width="832" height="832" rx="188" fill="#FFFFFF"/>'
      + '<svg x="160" y="290" width="704" height="444" viewBox="' + viewBox + '">' + shape('blue') + '</svg></svg>';
  }
  return { color: color, viewBox: viewBox, path: path, svg: svg, iconSvg: iconSvg };
});
