(function (root) {
  'use strict';

  var profiles = {
    screen: { width: 320, height: 240 },
    'avatar-only': { width: 160, height: 160 }
  };
  var poses = ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted', 'pet', 'wave', 'cheer', 'rest'];
  var plushCharacter = 'pal-capsule';
  var plushPoses = {
    idle: { asset: 'idle.png', frame: 208 },
    queued: { asset: 'queued.png', frame: 208 },
    waiting: { asset: 'waiting.png', frame: 192 },
    thinking: { asset: 'thinking.png', frame: 184 },
    working: { asset: 'working.png', frame: 187 },
    done: { asset: 'done.png', frame: 184 },
    error: { asset: 'error.png', frame: 188 },
    interrupted: { asset: 'interrupted.png', frame: 180 }
  };

  function profileFor(config) {
    if (config.profile === undefined || config.profile === null || config.profile === '') {
      return Number(config.width) === 160 || Number(config.height) === 160 ? 'avatar-only' : 'screen';
    }
    return String(config.profile);
  }

  async function render(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('avatar render config must be an object');
    var profile = profileFor(config);
    var size = profiles[profile];
    if (!size) throw new TypeError('profile must be screen or avatar-only');
    if ((config.width !== undefined && Number(config.width) !== size.width) ||
        (config.height !== undefined && Number(config.height) !== size.height)) {
      throw new TypeError('profile dimensions do not match the requested avatar render size');
    }

    var avatars = root.OpenBotAvatars;
    if (!avatars || !avatars.ids) throw new Error('OpenBotAvatars is not ready');
    var avatarId = String(config.avatar || 'orbit');
    if (avatars.ids.indexOf(avatarId) < 0) throw new TypeError('avatar must be an existing OpenBot avatar id');
    var pose = String(config.pose || 'idle');
    if (poses.indexOf(pose) < 0) throw new TypeError('pose must be a supported OpenBot companion pose');
    var color = config.color === undefined || config.color === null || config.color === ''
      ? avatars.meta[avatars.displayFor(avatarId)].tone
      : String(config.color);
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw new TypeError('color must be a six-digit hexadecimal color');
    var name = config.name === undefined || config.name === null ? avatars.label(avatarId) : String(config.name);
    var status = config.status === undefined || config.status === null ? '' : String(config.status);
    var presence = config.presence === undefined || config.presence === null ? 'idle' : String(config.presence);

    var viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) viewport.setAttribute('content', 'width=' + size.width + ', height=' + size.height + ', initial-scale=1');
    document.documentElement.dataset.hardwareAvatarProfile = profile;
    document.body.dataset.hardwareAvatarProfile = profile;
    document.body.dataset.companionMode = 'lively';
    document.body.dataset.presence = presence;
    document.body.dataset.pageHidden = 'false';
    document.documentElement.style.setProperty('--avatar-halo-color', color.toLowerCase());

    var nameElement = document.getElementById('pet-name');
    var statusElement = document.getElementById('pet-status');
    var touch = document.getElementById('pet-touch');
    var stage = document.getElementById('pet-stage');
    var holder = document.getElementById('pet-avatar');
    if (!nameElement || !statusElement || !touch || !stage || !holder) throw new Error('avatar render page is missing required elements');

    delete document.body.dataset.hardwareAvatarReady;
    nameElement.textContent = name;
    statusElement.textContent = status;
    touch.dataset.pose = pose;
    stage.dataset.pose = pose;
    holder.innerHTML = avatars.markup(avatarId, color, { size: 'companion', pose: pose });
    var avatar = holder.querySelector('.ob-avatar');
    if (!avatar) throw new Error('avatar markup did not produce a companion');
    avatars.setExpression(avatar, pose);
    Array.prototype.forEach.call(holder.querySelectorAll('svg.obf-avatar, svg.obx-avatar'), function (svg) {
      svg.dataset.motion = 'auto';
    });

    var plushPose = profile === 'avatar-only' && avatar.dataset.displayAvatar === plushCharacter
      ? plushPoses[pose]
      : null;
    var plushImage = null;
    if (plushPose) {
      avatar.classList.add('hardware-plush-render');
      avatar.dataset.hardwarePlushPose = pose;
      avatar.style.setProperty('--hardware-plush-frame-size', plushPose.frame + 'px');
      plushImage = document.createElement('img');
      plushImage.className = 'hardware-plush-image';
      plushImage.alt = '';
      plushImage.setAttribute('aria-hidden', 'true');
      plushImage.draggable = false;
      plushImage.decoding = 'async';
      plushImage.src = 'assets/hardware-plush/' + plushPose.asset;
      if (typeof plushImage.decode === 'function') {
        await plushImage.decode();
      } else {
        await new Promise(function (resolve, reject) {
          plushImage.onload = resolve;
          plushImage.onerror = reject;
        });
      }
      if (plushImage.naturalWidth !== 1254 || plushImage.naturalHeight !== 1254) {
        throw new Error('hardware plush avatar asset has unexpected dimensions');
      }
      avatar.appendChild(plushImage);
      await new Promise(function (resolve) {
        root.requestAnimationFrame(function () {
          root.requestAnimationFrame(resolve);
        });
      });
    }
    // Agent HUD identities use local PNGs; wait for both themes before sampling.
    await Promise.all(Array.from(holder.querySelectorAll('img')).map(function (image) {
      if (typeof image.decode === 'function') return image.decode();
      if (image.complete) {
        if (image.naturalWidth > 0) return Promise.resolve();
        return Promise.reject(new Error('avatar image failed to load'));
      }
      return new Promise(function (resolve, reject) { image.onload = resolve; image.onerror = reject; });
    }));
    await new Promise(function (resolve) { root.requestAnimationFrame(function () { root.requestAnimationFrame(resolve); }); });
    document.body.dataset.hardwareAvatarReady = 'true';

    var svg = holder.querySelector('svg[data-character], svg[data-state]');
    var bounds = [nameElement, avatar, statusElement].map(function (element) {
      var rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    });
    return {
      profile: profile,
      avatar: avatarId,
      displayAvatar: avatar.dataset.displayAvatar,
      character: svg ? (svg.dataset.character || svg.dataset.state) : avatar.dataset.displayAvatar.slice(4),
      hardwarePlush: plushPose ? { asset: plushPose.asset, frame: plushPose.frame } : null,
      name: name,
      pose: pose,
      presence: presence,
      status: status,
      width: size.width,
      height: size.height,
      wrapperAnimation: root.getComputedStyle(avatar).animationName,
      artworkAnimation: root.getComputedStyle(holder.querySelector('.obf-body, .obx-body') || avatar).animationName,
      pageWidth: document.documentElement.clientWidth,
      pageHeight: document.documentElement.clientHeight,
      overflow: document.documentElement.scrollWidth > size.width || document.documentElement.scrollHeight > size.height,
      nameHasMarkup: Boolean(nameElement.querySelector('*')),
      bounds: bounds
    };
  }

  function setTime(milliseconds) {
    var time = Number(milliseconds);
    if (!Number.isFinite(time) || time < 0 || time > 600000) throw new TypeError('time must be a number between 0 and 600000 milliseconds');
    var animations = document.getAnimations();
    animations.forEach(function (animation) {
      try {
        animation.pause();
        animation.currentTime = time;
      } catch (_) {}
    });
    return { timeMs: time, animationCount: animations.length };
  }

  root.OpenBotHardwareAvatar = { render: render, setTime: setTime };
})(window);
