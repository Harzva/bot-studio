#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const svgDir = path.join(root, 'svg');
fs.mkdirSync(svgDir, { recursive: true });

const viewBox = '100 300 1050 660';
const colors = {
  brandblue: { name: 'Brand blue', hex: '#075BFF', light: 'light-and-dark', note: 'Primary palette blue.' },
  green: { name: 'Green', hex: '#087F5B', light: 'light-and-dark', note: 'Deep green from the product status palette.' },
  amber: { name: 'Amber', hex: '#B85C00', light: 'light-and-dark', note: 'Warm amber with a readable light-surface edge.' },
  purple: { name: 'Purple', hex: '#6842C5', light: 'light-and-dark', note: 'Cool purple from the product accent range.' },
  coral: { name: 'Coral', hex: '#C8454B', light: 'light-and-dark', note: 'Muted coral from the product accent range.' },
  ink: { name: 'Ink', hex: '#24262B', light: 'light-only', note: 'Use on light surfaces; use reverse white on dark surfaces.' }
};

// The first path is copied exactly from renderer/openbot-brand.js. Each shape
// remains one even-odd outline with three transparent counters.
const shapes = {
  master: {
    name: 'Master',
    note: 'Exact incumbent rounded OB silhouette.',
    d: 'M434 336C496 336 549 356 595 383C616 397 635 399 653 380C678 352 695 339 741 339H902C993 339 1058 387 1058 482C1058 523 1036 547 1007 587C1071 630 1111 720 1111 759C1111 852 1044 914 946 914H809C730 914 683 909 649 879C632 862 614 844 590 861C543 894 490 918 434 918C273 918 146 787 146 627C146 466 274 336 434 336Z M558 629A126 121 0 1 1 306 629A126 121 0 1 1 558 629Z M808 451H847C881 451 906 475 906 509C906 544 883 568 847 568H808C775 568 750 544 750 509C750 476 775 451 808 451Z M802 655H901C941 655 972 687 972 726C972 766 940 797 901 797H802C762 797 732 766 732 726C732 687 763 655 802 655Z'
  },
  engineering: {
    name: 'Engineering',
    note: '方正肩线、明确转角与更稳的工程比例。',
    d: 'M408 352H558C596 352 625 364 654 388L681 411C697 425 716 424 733 405L759 376C779 354 805 346 842 346H944C1033 346 1086 400 1086 486V542C1086 572 1076 593 1054 616L1037 634C1074 669 1096 714 1096 766V789C1096 870 1040 914 952 914H824C785 914 750 904 720 884L686 861C669 850 652 851 632 869C594 902 542 922 470 922H408C257 922 156 826 156 644V611C156 454 257 352 408 352Z M548 624V701C548 731 529 753 497 753H360C326 753 305 730 305 699V624C305 584 332 558 368 558H492C527 558 548 582 548 624Z M803 456H854C889 456 910 480 910 514C910 548 889 571 854 571H803C769 571 746 548 746 514C746 480 769 456 803 456Z M793 657H911C950 657 976 686 976 727V745C976 777 951 799 911 799H793C753 799 728 776 728 745V727C728 686 754 657 793 657Z'
  },
  creative: {
    name: 'Creative',
    note: '舒展的不对称曲线，保留一体相连的 OB 结构。',
    d: 'M432 320C500 311 568 334 624 377C647 395 668 399 691 369C716 336 749 319 795 326H931C1021 330 1080 383 1089 470C1094 518 1071 551 1032 589C1091 636 1127 705 1122 774C1117 866 1050 932 947 938H826C748 938 696 920 649 891C627 877 611 858 587 878C535 922 472 945 401 940C237 928 117 800 120 626C123 470 256 341 432 320Z M575 624C575 704 520 772 432 772C344 772 286 704 286 624C286 542 348 476 434 476C520 476 575 542 575 624Z M813 444C849 439 883 457 895 489C908 524 893 557 858 572L819 587C784 600 752 580 747 546C742 512 760 472 793 454Z M796 649C837 640 886 649 911 681C941 720 925 770 881 792L806 829C767 847 732 823 731 783C730 740 751 672 796 649Z'
  },
  calm: {
    name: 'Calm',
    note: '更窄、更高、更安静的比例，适合紧凑界面。',
    d: 'M424 310C479 310 531 325 571 350C592 363 610 364 625 345C647 319 673 306 711 306H848C931 306 988 358 988 445C988 484 973 509 947 541C996 580 1022 641 1022 714C1022 816 959 884 870 884H776C720 884 682 873 651 852C632 839 616 834 598 852C561 890 513 916 454 930C316 954 213 860 214 710C215 524 303 310 424 310Z M527 633V721C527 786 489 828 425 828C360 828 317 782 317 716V633C317 555 364 504 426 504C488 504 527 555 527 633Z M751 433H804C840 433 862 458 862 497C862 536 840 561 804 561H751C716 561 693 536 693 497C693 458 716 433 751 433Z M746 646H858C897 646 921 677 921 718V738C921 780 897 808 858 808H746C707 808 683 780 683 738V718C683 677 707 646 746 646Z'
  }
};

function svg(id, colorId) {
  const shape = shapes[id];
  const color = colors[colorId];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" role="img" aria-labelledby="title desc">\n  <title id="title">OpenBot ${shape.name} · ${color.name}</title>\n  <desc id="desc">OB linked silhouette with three transparent counters.</desc>\n  <path fill="${color.hex}" fill-rule="evenodd" d="${shape.d}"/>\n</svg>\n`;
}

const manifest = {
  schema: 'openbot.ob-family/1',
  product: 'OpenBot',
  sourceOfTruth: 'renderer/openbot-brand.js',
  incumbent: { shape: 'master', exact: true, viewBox, note: 'The master path is the current product mark and is unchanged.' },
  surfaces: {
    light: 'All six colors are intended for light surfaces.',
    dark: 'Use brandblue, green, amber, purple, or coral on dark surfaces; ink is light-surface only. Use reverse white (#FFFFFF) when a dark-surface ink treatment is needed.',
    reverseWhite: '#FFFFFF'
  },
  shapes: Object.fromEntries(Object.entries(shapes).map(([id, shape]) => [id, { name: shape.name, note: shape.note, path: shape.d }])),
  colors: Object.fromEntries(Object.entries(colors).map(([id, color]) => [id, { name: color.name, hex: color.hex, surfaceUse: color.light, note: color.note }])),
  reverseWhite: Object.keys(shapes).map(shape => ({ shape, file: `svg/ob-${shape}-reverse-white.svg` })),
  combinations: []
};

for (const shapeId of Object.keys(shapes)) {
  for (const colorId of Object.keys(colors)) {
    const filename = `ob-${shapeId}-${colorId}.svg`;
    fs.writeFileSync(path.join(svgDir, filename), svg(shapeId, colorId), { mode: 0o644 });
    manifest.combinations.push({ shape: shapeId, color: colorId, file: `svg/${filename}` });
  }
}

// Reverse treatments are semantic preview assets, not one of the six palette colors.
// Keeping one per shape lets the dark specimen grid preserve the silhouette comparison.
for (const shapeId of Object.keys(shapes)) {
  fs.writeFileSync(path.join(svgDir, `ob-${shapeId}-reverse-white.svg`), svg(shapeId, 'ink').replace('#24262B', '#FFFFFF'), { mode: 0o644 });
}
fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
console.log(`Generated ${manifest.combinations.length} OB family SVGs in ${svgDir}`);
