/* Generated from the bundled Habblaud MIT art by scripts/export-task-command-art.js. */
(function (root) {
  'use strict';
  var frames = {
    "desk": {
      "x": 1,
      "y": 1,
      "w": 34,
      "h": 35,
      "ax": 17,
      "ay": 34
    },
    "desk_active": {
      "x": 37,
      "y": 1,
      "w": 34,
      "h": 35,
      "ax": 17,
      "ay": 34
    },
    "desk_documents": {
      "x": 73,
      "y": 1,
      "w": 34,
      "h": 35,
      "ax": 17,
      "ay": 34
    },
    "desk_back": {
      "x": 109,
      "y": 1,
      "w": 34,
      "h": 25,
      "ax": 17,
      "ay": 24
    },
    "office_chair": {
      "x": 145,
      "y": 1,
      "w": 14,
      "h": 14,
      "ax": 7,
      "ay": 13
    },
    "office_chair_front": {
      "x": 161,
      "y": 1,
      "w": 16,
      "h": 25,
      "ax": 8,
      "ay": 24
    },
    "bookshelf": {
      "x": 179,
      "y": 1,
      "w": 34,
      "h": 40,
      "ax": 17,
      "ay": 38
    },
    "binder_shelf": {
      "x": 215,
      "y": 1,
      "w": 18,
      "h": 40,
      "ax": 9,
      "ay": 38
    },
    "plant_tall": {
      "x": 1,
      "y": 43,
      "w": 27,
      "h": 40,
      "ax": 13,
      "ay": 39
    },
    "plant_small": {
      "x": 30,
      "y": 43,
      "w": 13,
      "h": 15,
      "ax": 6,
      "ay": 14
    },
    "sofa": {
      "x": 45,
      "y": 43,
      "w": 50,
      "h": 29,
      "ax": 25,
      "ay": 28
    },
    "floor_lamp": {
      "x": 97,
      "y": 43,
      "w": 14,
      "h": 41,
      "ax": 7,
      "ay": 41
    },
    "coffee_table": {
      "x": 113,
      "y": 43,
      "w": 32,
      "h": 16,
      "ax": 16,
      "ay": 16
    },
    "filing_cabinet": {
      "x": 147,
      "y": 43,
      "w": 16,
      "h": 25,
      "ax": 8,
      "ay": 24
    },
    "window": {
      "x": 165,
      "y": 43,
      "w": 32,
      "h": 24,
      "ax": 16,
      "ay": 28
    },
    "poster": {
      "x": 199,
      "y": 43,
      "w": 15,
      "h": 19,
      "ax": 7,
      "ay": 29
    },
    "whiteboard": {
      "x": 1,
      "y": 86,
      "w": 47,
      "h": 23,
      "ax": 23,
      "ay": 28
    },
    "shelf_wall": {
      "x": 50,
      "y": 86,
      "w": 32,
      "h": 25,
      "ax": 16,
      "ay": 29
    },
    "printer": {
      "x": 84,
      "y": 86,
      "w": 18,
      "h": 29,
      "ax": 9,
      "ay": 28
    },
    "water_cooler": {
      "x": 104,
      "y": 86,
      "w": 15,
      "h": 37,
      "ax": 7,
      "ay": 36
    },
    "bench": {
      "x": 121,
      "y": 86,
      "w": 34,
      "h": 24,
      "ax": 17,
      "ay": 23
    },
    "coffee_machine": {
      "x": 157,
      "y": 86,
      "w": 16,
      "h": 35,
      "ax": 8,
      "ay": 34
    },
    "rug": {
      "x": 1,
      "y": 125,
      "w": 112,
      "h": 72,
      "ax": 56,
      "ay": 36
    },
    "rug_small": {
      "x": 115,
      "y": 125,
      "w": 72,
      "h": 46,
      "ax": 36,
      "ay": 23
    },
    "floor": {
      "x": 189,
      "y": 125,
      "w": 64,
      "h": 64,
      "ax": 0,
      "ay": 0
    }
  };
  root.OpenBotTaskCommandArt = function () {
    var image = new Image();
    image.src = 'assets/task-command-office/atlas.png';
    return Object.fromEntries(Object.entries(frames).map(function (pair) {
      return [pair[0], Object.assign({ image: image }, pair[1])];
    }));
  };
})(window);
