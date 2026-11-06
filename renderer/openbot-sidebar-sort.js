/* Local list layout. The shared Bot pointer controller owns capture, Escape and click suppression. */
(function (root) {
  'use strict';

  function ordered(bots, order) {
    var rank = new Map(order.map(function (id, index) { return [id, index]; }));
    return bots.slice().sort(function (a, b) {
      return (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size);
    });
  }

  // Only the slots occupied by this visible lane participate in the reorder.
  // A search or Space projection therefore leaves other Bots at their own slots.
  function insertAt(order, lane, id, anchor, after) {
    var participants = new Set(lane.concat(id));
    var next = lane.filter(function (item) { return item !== id; });
    var at = anchor ? next.indexOf(anchor) + Number(after) : next.length;
    next.splice(at, 0, id);
    var cursor = 0;
    return order.map(function (item) { return participants.has(item) ? next[cursor++] : item; });
  }

  function create(options) {
    var list = options.list;
    var active = null, marker = null, deferred = false;
    var frame = 0, speed = 0, pointerX = 0, pointerY = 0;

    function source(node) {
      if (!node || node.closest('input,textarea,[contenteditable="true"],button:not(.bot-select),[role="menu"]')) return null;
      var row = node.closest('.bot-item');
      return row && list.contains(row) && row.parentElement.hasAttribute('data-sidebar-sort-zone') ? row : null;
    }

    function begin(row) {
      if (!list.contains(row)) return;
      var context = options.context();
      if (!context.visibleIds.includes(row.dataset.id)) return;
      active = {row: row, key: context.key};
      list.dataset.sidebarDragging = 'true';
    }

    function mark(next) {
      if (marker && (!next || marker.node !== next.node)) delete marker.node.dataset.botDropPosition;
      if (next) next.node.dataset.botDropPosition = next.position;
      marker = next;
    }

    function locate(x, y) {
      var node = document.elementFromPoint(x, y);
      var zone = node && node.closest('[data-sidebar-sort-zone]');
      if (!zone || !list.contains(zone)) return null;
      var row = node.closest('.bot-item');
      if (row === active.row) return null;
      if (!row) return {zone: zone, node: zone, position: 'inside'};
      var bounds = row.getBoundingClientRect();
      var horizontal = zone.dataset.sidebarSortZone === 'pins' && !list.closest('[data-compact="true"]');
      var after = horizontal ? x >= bounds.left + bounds.width / 2 : y >= bounds.top + bounds.height / 2;
      return {zone: zone, node: row, position: after ? 'after' : 'before', anchor: row.dataset.id};
    }

    function scrollStep() {
      frame = 0;
      if (!active || !speed) return;
      var top = list.scrollTop;
      list.scrollTop += speed;
      if (list.scrollTop === top) return;
      mark(locate(pointerX, pointerY));
      frame = root.requestAnimationFrame(scrollStep);
    }

    function target(x, y) {
      if (!active || !list.contains(active.row)) return null;
      var bounds = list.getBoundingClientRect();
      pointerX = x;
      pointerY = y;
      speed = 0;
      if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
        var edge = 30;
        if (y < bounds.top + edge) speed = -Math.ceil((bounds.top + edge - y) / 3);
        else if (y > bounds.bottom - edge) speed = Math.ceil((y - bounds.bottom + edge) / 3);
      }
      if (speed && !frame) frame = root.requestAnimationFrame(scrollStep);
      mark(locate(x, y));
      return marker;
    }

    function finish() {
      if (frame) root.cancelAnimationFrame(frame);
      frame = speed = 0;
      mark(null);
      active = null;
      delete list.dataset.sidebarDragging;
      if (deferred) {
        deferred = false;
        options.render();
      }
    }

    function deferRender() {
      if (!active) return false;
      if (active.key !== options.context().key) {
        deferred = false;
        finish();
        return false;
      }
      deferred = true;
      return true;
    }

    function drop(place) {
      if (!active || !place || !list.contains(place.node)) return;
      var context = options.context(), id = active.row.dataset.id;
      if (context.key !== active.key || !context.visibleIds.includes(id)) return;
      var org = options.read();
      var isPin = place.zone.dataset.sidebarSortZone === 'pins';
      var groupId = place.zone.dataset.groupId;
      var group = org.groups.find(function (g) { return g.id === groupId; });
      if (!isPin && groupId && !group) return;
      var lane = Array.from(place.zone.querySelectorAll('.bot-item'), function (el) { return el.dataset.id; });
      if (place.anchor && !lane.includes(place.anchor)) return;
      if (isPin) {
        var pins = org.pins.includes(id) ? org.pins : org.pins.concat(id);
        org.pins = insertAt(pins, lane, id, place.anchor, place.position === 'after');
      } else {
        var all = new Set(context.allIds);
        var order = Array.from(new Set(org.order.filter(function (item) { return all.has(item); }).concat(context.allIds)));
        // A collapsed heading is an append target too. Its members have no row elements.
        if (!lane.length && !place.zone.hasAttribute('data-sidebar-empty-drop')) {
          var visible = new Set(context.visibleIds);
          var grouped = new Set(org.groups.flatMap(function (g) { return g.botIds; }));
          lane = order.filter(function (item) {
            return visible.has(item) && !org.pins.includes(item) && (group ? group.botIds.includes(item) : !grouped.has(item));
          });
        }
        org.order = insertAt(order, lane, id, place.anchor, place.position === 'after');
        org.pins = org.pins.filter(function (item) { return item !== id; });
        org.groups.forEach(function (g) {
          if (g !== group) g.botIds = g.botIds.filter(function (item) { return item !== id; });
        });
        if (group && !group.botIds.includes(id)) group.botIds.push(id);
      }
      // write() rerenders on success. A failed write still releases the gesture.
      finish();
      options.write(org);
    }

    return {source: source, begin: begin, target: target, drop: drop, finish: finish, deferRender: deferRender};
  }
  root.OpenBotSidebarSort = {ordered: ordered, create: create};
})(window);
