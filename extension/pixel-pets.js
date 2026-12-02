'use strict';

/**
 * Interactive Pixel Pet Playground for the Extension Support Author modal.
 * Pure local HTML5 Canvas 2D (MV3 CSP compliant, zero external assets/scripts).
 * Adapted from the beloved AuraDock SupportAuthorWindow / PixelPetPlayground aesthetic.
 */
(function (root) {
  const LOGICAL_W = 356;
  const LOGICAL_H = 118;
  const GROUND_Y = 104;
  const U = 2.7;

  const CUTE_QUOTES = [
    '干杯! 快乐水 +1 ♥',
    'rua~ 谢谢投喂!',
    '贴贴~ 今天也要开心',
    '熬夜写代码能量 +99',
    '喵呜~ 祝你暴富!',
    '呼噜噜~ 好喜欢你'
  ];

  // Sprite definitions (exact pixel art matrices)
  const CHESTNUT_PAL = {
    C: '#8D5538',
    H: '#B37350',
    B: '#DA7B58',
    E: '#1E1E28',
    P: '#FB8FA8',
    L: '#B95E42'
  };
  const CHESTNUT_A = [
    '   CCCCCC   ',
    '  CHHHHHHC  ',
    ' CCCCCCCCCC ',
    ' BBBBBBBBBB ',
    'BBEBPPPPBEBB',
    ' BBBBBBBBBB ',
    '  LL    LL  '
  ];
  const CHESTNUT_B = [
    '   CCCCCC   ',
    '  CHHHHHHC  ',
    ' CCCCCCCCCC ',
    ' BBBBBBBBBB ',
    'BBEBPPPPBEBB',
    ' BBBBBBBBBB ',
    '   LL  LL   '
  ];

  const WIZARD_PAL = {
    W: '#4F419B',
    G: '#FACC15',
    V: '#7C62CF',
    E: '#161622',
    P: '#F472B6',
    F: '#5B47A8'
  };
  const WIZARD_A = [
    '    WW     ',
    '   WGWW    ',
    '  WWWWWW   ',
    ' WWWWWWWW  ',
    ' VVVVVVVV  ',
    'VVEVPPVEVV ',
    ' VVVVVVVV  ',
    '  FF  FF   '
  ];
  const WIZARD_B = [
    '    WW     ',
    '   WGWW    ',
    '  WWWWWW   ',
    ' WWWWWWWW  ',
    ' VVVVVVVV  ',
    'VVEVPPVEVV ',
    ' VVVVVVVV  ',
    '   FFFF    '
  ];

  const WHALE_PAL = {
    B: '#2563EB',
    L: '#60A5FA',
    W: '#DBEAFE',
    E: '#0F172A',
    P: '#FB7185'
  };
  const WHALE_SLEEP = [
    '  BBBBBBBBB     ',
    ' BBBBBBBBBBB  B ',
    'BBEEBBBBBEEBBBB ',
    'BBPBBBBBBBPBBB  ',
    ' LLLLLLLLLLL    ',
    '  WWWWWWWWW     '
  ];
  const WHALE_AWAKE = [
    '  BBBBBBBBB   B ',
    ' BBBBBBBBBBB BB ',
    'BBWEBBBBBEWBBB  ',
    'BBPBBBBBBBPBBB  ',
    ' LLLLLLLLLLL    ',
    '  WWWWWWWWW     '
  ];

  const TOWER_BOT_PAL = {
    O: '#D96B4B',
    H: '#EA8F70',
    C: '#E2E8F0',
    E: '#181824',
    P: '#FB8FA8',
    M: '#C8B89A'
  };
  const TOWER_BOT_OPEN = [
    '  CCCCCCCCCC  ',
    ' OOOOOOOOOOOO ',
    'OHOOOOOOOOOOHO',
    'OOEOOOOOOOEOOO',
    'OOOPOOOOOOPOOO',
    ' OOOOOOOOOOOO ',
    ' OOOOOOOOOOOO ',
    '  OO  OO  OO M'
  ];
  const TOWER_BOT_BLINK = [
    '  CCCCCCCCCC  ',
    ' OOOOOOOOOOOO ',
    'OHOOOOOOOOOOHO',
    'OOHHOOOOOOHHOO',
    'OOOPOOOOOOPOOO',
    ' OOOOOOOOOOOO ',
    ' OOOOOOOOOOOO ',
    '  OO  OO  OO M'
  ];

  const TOWER_MID_PAL = {
    V: '#9575E6',
    L: '#B9A3F7',
    S: '#E2E8F0',
    E: '#181824',
    P: '#F472B6'
  };
  const TOWER_MID_OPEN = [
    '  LL      LL ',
    ' VVVVVVVVVVV ',
    'VVEVVVVVVEVVV',
    'VVPVVVVVVPVVV',
    ' VVVVVVVVVVV ',
    ' VVVVVVVVVVV ',
    '  VV  VV  VV '
  ];
  const TOWER_MID_BLINK = [
    '  LL      LL ',
    ' VVVVVVVVVVV ',
    'VVLVVVVVVLVVV',
    'VVPVVVVVVPVVV',
    ' VVVVVVVVVVV ',
    ' VVVVVVVVVVV ',
    '  VV  VV  VV '
  ];

  const TOWER_TOP_PAL = {
    W: '#E8EEFA',
    S: '#C0CEEB',
    A: '#9AAFDC',
    E: '#181828',
    P: '#FB7185'
  };
  const TOWER_TOP_OPEN = [
    'A  SS    SS  A',
    'AAWWWWWWWWWWAA',
    ' SWWWWWWWWWWS ',
    ' WWEWWWWWWWEW ',
    ' WWPWWWWWWPWW ',
    ' WWWWWWWWWWWW ',
    '  SS      SS  '
  ];
  const TOWER_TOP_BLINK = [
    'A  SS    SS  A',
    'AAWWWWWWWWWWAA',
    ' SWWWWWWWWWWS ',
    ' WWSSWWWWSSWW ',
    ' WWPWWWWWWPWW ',
    ' WWWWWWWWWWWW ',
    '  SS      SS  '
  ];

  const HEART_GRID = [
    ' R R ',
    'RRRRR',
    'RRRRR',
    ' RRR ',
    '  R  '
  ];
  const HEART_COLORS = ['#FB7185', '#F472B6', '#38BDF8'];

  function playSoftChime(kind) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!playSoftChime._ctx) {
        playSoftChime._ctx = new AudioCtx();
      }
      const ctx = playSoftChime._ctx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const notes = kind === 'sparkle' ? [659.25, 880, 1174.66] : [523.25];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.045);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.045);
        gain.gain.exponentialRampToValueAtTime(0.035, now + idx * 0.045 + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.045 + 0.14);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.045);
        osc.stop(now + idx * 0.045 + 0.16);
      });
    } catch {
      // Audio playback is strictly optional
    }
  }

  function drawSprite(ctx, rows, pal, x, y, unit, opts = {}) {
    const w = rows[0].length * unit;
    const h = rows.length * unit;
    const scaleX = opts.scaleX ?? 1;
    const scaleY = opts.scaleY ?? 1;

    ctx.save();
    ctx.translate(x + w * 0.5, y + h);
    ctx.scale(scaleX, scaleY);
    ctx.translate(-w * 0.5, -h);

    if (opts.shadow) {
      ctx.fillStyle = opts.shadowColor || 'rgba(0,0,0,0.28)';
      ctx.beginPath();
      const sw = w * 0.72;
      const sx = w * 0.14;
      const sy = h - 1.5;
      ctx.roundRect ? ctx.roundRect(sx, sy, sw, 3, 1.5) : ctx.fillRect(sx, sy, sw, 3);
      ctx.fill();
    }

    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      let c = 0;
      while (c < row.length) {
        const ch = row[c];
        const color = pal[ch];
        if (!color) {
          c++;
          continue;
        }
        let end = c + 1;
        while (end < row.length && row[end] === ch) end++;
        ctx.fillStyle = color;
        ctx.fillRect(
          Math.round(c * unit),
          Math.round(r * unit),
          Math.ceil((end - c) * unit),
          Math.ceil(unit)
        );
        c = end;
      }
    }
    ctx.restore();
  }

  function createPixelPetPlayground(canvasEl, bubbleEl) {
    const ctx = canvasEl.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvasEl.width = Math.round(LOGICAL_W * dpr);
    canvasEl.height = Math.round(LOGICAL_H * dpr);
    canvasEl.style.width = `${LOGICAL_W}px`;
    canvasEl.style.height = `${LOGICAL_H}px`;

    let rafId = null;
    let lastTs = 0;
    let clockSec = 0;
    let nextZzzSec = 0.25;
    let nextBlinkSec = 2.4;
    let blinkUntilSec = -1;
    let bubbleHideAtSec = -1;

    const walkers = [
      {
        name: '小栗子',
        pal: CHESTNUT_PAL,
        frameA: CHESTNUT_A,
        frameB: CHESTNUT_B,
        x: 28,
        minX: 10,
        maxX: 78,
        speed: 22,
        dir: 1,
        w: CHESTNUT_A[0].length * U,
        h: CHESTNUT_A.length * U,
        hopOffset: 0,
        hopVel: 0,
        pauseUntil: 0,
        shadow: true
      },
      {
        name: '星帽精灵',
        pal: WIZARD_PAL,
        frameA: WIZARD_A,
        frameB: WIZARD_B,
        x: 282,
        minX: 250,
        maxX: 314,
        speed: 18,
        dir: -1,
        w: WIZARD_A[0].length * U,
        h: WIZARD_A.length * U,
        hopOffset: 0,
        hopVel: 0,
        pauseUntil: 0,
        shadow: false
      }
    ];

    const whaleW = WHALE_SLEEP[0].length * U;
    const whaleH = WHALE_SLEEP.length * U;
    const whale = {
      x: 118,
      baseY: GROUND_Y - whaleH + 1,
      centerX: 118 + whaleW * 0.45,
      awakeUntil: -1,
      hopOffset: 0,
      hopVel: 0
    };

    const botH = TOWER_BOT_OPEN.length * U;
    const midH = TOWER_MID_OPEN.length * U;
    const topH = TOWER_TOP_OPEN.length * U;
    const botY = GROUND_Y - botH + 1;
    const midY = botY - midH + 2.5;
    const topY = midY - topH + 2.5;
    const towerX = 194;

    const tower = [
      {
        pal: TOWER_BOT_PAL,
        open: TOWER_BOT_OPEN,
        blink: TOWER_BOT_BLINK,
        x: towerX,
        baseY: botY,
        phase: 0.0,
        hopOffset: 0,
        hopVel: 0
      },
      {
        pal: TOWER_MID_PAL,
        open: TOWER_MID_OPEN,
        blink: TOWER_MID_BLINK,
        x: towerX + 2.5,
        baseY: midY,
        phase: 0.9,
        hopOffset: 0,
        hopVel: 0
      },
      {
        pal: TOWER_TOP_PAL,
        open: TOWER_TOP_OPEN,
        blink: TOWER_TOP_BLINK,
        x: towerX + 1,
        baseY: topY,
        phase: 1.8,
        hopOffset: 0,
        hopVel: 0
      }
    ];

    const particles = [];

    function spawnZzz(x, y) {
      particles.push({
        kind: 'zzz',
        text: Math.random() > 0.45 ? 'z' : 'Z',
        x,
        y,
        age: 0,
        life: 1.45,
        vx: 8 + Math.random() * 6,
        vy: -18
      });
    }

    function spawnHeart(x, y) {
      const color = HEART_COLORS[Math.floor(Math.random() * HEART_COLORS.length)];
      particles.push({
        kind: 'heart',
        color,
        x,
        y,
        age: 0,
        life: 1.15 + Math.random() * 0.35,
        vx: (Math.random() - 0.5) * 28,
        vy: -32 - Math.random() * 18
      });
    }

    function showBubble(text) {
      if (!bubbleEl) return;
      bubbleEl.textContent = text;
      bubbleEl.classList.add('visible');
      bubbleHideAtSec = clockSec + 2.3;
    }

    function celebrate(clickX, clickY, customQuote) {
      playSoftChime('sparkle');

      for (const w of walkers) {
        w.hopVel = -92 - Math.random() * 34;
      }
      tower.forEach((m, i) => {
        m.hopVel = -64 - i * 22;
      });
      whale.awakeUntil = clockSec + 2.4;
      whale.hopVel = -70;

      const baseX = typeof clickX === 'number' ? clickX : whale.centerX + 16;
      const baseY = typeof clickY === 'number' ? clickY : 64;

      for (let i = 0; i < 6; i++) {
        const spreadX =
          typeof clickX === 'number'
            ? (Math.random() - 0.5) * 64
            : 16 + Math.random() * 84;
        const hx = Math.max(18, Math.min(LOGICAL_W - 22, baseX + spreadX));
        const hy = Math.max(32, Math.min(GROUND_Y - 12, baseY + (Math.random() - 0.5) * 26));
        spawnHeart(hx, hy);
      }

      const quote =
        customQuote && String(customQuote).trim()
          ? String(customQuote).trim()
          : CUTE_QUOTES[Math.floor(Math.random() * CUTE_QUOTES.length)];
      showBubble(quote);
    }

    function step(dt) {
      clockSec += dt;

      if (clockSec >= nextBlinkSec) {
        blinkUntilSec = clockSec + 0.14;
        nextBlinkSec = clockSec + 2.4 + Math.random() * 2.2;
      }

      for (const w of walkers) {
        if (clockSec >= w.pauseUntil) {
          w.x += w.dir * w.speed * dt;
          if (w.x <= w.minX) {
            w.x = w.minX;
            w.dir = 1;
            w.pauseUntil = clockSec + 0.65;
          } else if (w.x >= w.maxX) {
            w.x = w.maxX;
            w.dir = -1;
            w.pauseUntil = clockSec + 0.65;
          }
        }
        if (w.hopOffset !== 0 || w.hopVel !== 0) {
          w.hopVel += 280 * dt;
          w.hopOffset += w.hopVel * dt;
          if (w.hopOffset >= 0) {
            w.hopOffset = 0;
            w.hopVel = 0;
          }
        }
      }

      if (whale.hopOffset !== 0 || whale.hopVel !== 0) {
        whale.hopVel += 240 * dt;
        whale.hopOffset += whale.hopVel * dt;
        if (whale.hopOffset >= 0) {
          whale.hopOffset = 0;
          whale.hopVel = 0;
        }
      }
      if (clockSec >= whale.awakeUntil && clockSec >= nextZzzSec) {
        nextZzzSec = clockSec + 1.05;
        spawnZzz(whale.centerX + 10, whale.baseY - 4);
      }

      for (const m of tower) {
        if (m.hopOffset !== 0 || m.hopVel !== 0) {
          m.hopVel += 260 * dt;
          m.hopOffset += m.hopVel * dt;
          if (m.hopOffset >= 0) {
            m.hopOffset = 0;
            m.hopVel = 0;
          }
        }
      }

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.age += dt;
        if (p.age >= p.life) {
          particles.splice(i, 1);
          continue;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }

      if (bubbleEl && bubbleHideAtSec > 0 && clockSec >= bubbleHideAtSec) {
        bubbleEl.classList.remove('visible');
        bubbleHideAtSec = -1;
      }
    }

    function render() {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);

      // Rainbow runway + soft glow
      const rainbow = ctx.createLinearGradient(0, 0, LOGICAL_W, 0);
      rainbow.addColorStop(0.0, '#FB7185');
      rainbow.addColorStop(0.25, '#F59E0B');
      rainbow.addColorStop(0.5, '#34D399');
      rainbow.addColorStop(0.75, '#60A5FA');
      rainbow.addColorStop(1.0, '#BD30C7');

      ctx.save();
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = rainbow;
      ctx.fillRect(0, GROUND_Y - 1, LOGICAL_W, 6);
      ctx.restore();

      ctx.fillStyle = rainbow;
      ctx.fillRect(0, GROUND_Y, LOGICAL_W, 2.5);

      const blinking = clockSec < blinkUntilSec;

      // 1) Sleepy blue whale
      const awake = clockSec < whale.awakeUntil;
      const breath = Math.sin(clockSec * 2.2) * 0.045;
      drawSprite(
        ctx,
        awake ? WHALE_AWAKE : WHALE_SLEEP,
        WHALE_PAL,
        whale.x,
        whale.baseY + whale.hopOffset,
        U,
        {
          scaleX: 1 - breath * 0.6,
          scaleY: 1 + breath,
          shadow: true,
          shadowColor: 'rgba(190, 210, 255, 0.35)'
        }
      );

      // 2) Three-tier Pet Tower
      for (const m of tower) {
        const bob = Math.sin(clockSec * 3.1 + m.phase) * 1.4;
        const sy = 1 + Math.sin(clockSec * 3.1 + m.phase) * 0.03;
        drawSprite(
          ctx,
          blinking ? m.blink : m.open,
          m.pal,
          m.x,
          m.baseY + bob * 0.6 + m.hopOffset,
          U,
          { scaleX: 1, scaleY: sy }
        );
      }

      // 3) Ground patrol walkers (Chestnut & Wizard)
      for (const w of walkers) {
        const stepB = Math.floor(clockSec * 6.5) % 2 === 1 && clockSec >= w.pauseUntil;
        drawSprite(
          ctx,
          stepB ? w.frameB : w.frameA,
          w.pal,
          w.x,
          GROUND_Y - w.h + 1 + w.hopOffset,
          U,
          {
            scaleX: w.dir >= 0 ? 1 : -1,
            scaleY: w.hopOffset < -2 ? 1.08 : 1,
            shadow: w.shadow
          }
        );
      }

      // 4) Floating particles (pixel hearts + Zzz)
      for (const p of particles) {
        const ratio = p.age / p.life;
        const alpha = ratio < 0.2 ? ratio / 0.2 : Math.max(0, 1 - (ratio - 0.2) / 0.8);
        ctx.save();
        ctx.globalAlpha = alpha;
        if (p.kind === 'zzz') {
          ctx.font = 'bold 11px Consolas, "Microsoft YaHei UI", monospace';
          ctx.fillStyle = '#A5B4FC';
          ctx.fillText(p.text, p.x, p.y);
        } else {
          drawSprite(ctx, HEART_GRID, { R: p.color }, p.x, p.y, 2.0);
        }
        ctx.restore();
      }

      ctx.restore();
    }

    function loop(ts) {
      if (!lastTs) lastTs = ts;
      const dt = Math.min(0.05, Math.max(0.008, (ts - lastTs) / 1000));
      lastTs = ts;
      step(dt);
      render();
      rafId = window.requestAnimationFrame(loop);
    }

    function onClick(ev) {
      const rect = canvasEl.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * LOGICAL_W;
      const y = ((ev.clientY - rect.top) / Math.max(1, rect.height)) * LOGICAL_H;
      celebrate(x, y, null);
    }

    canvasEl.addEventListener('click', onClick);

    return {
      start() {
        if (rafId !== null) return;
        lastTs = 0;
        rafId = window.requestAnimationFrame(loop);
      },
      stop() {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
      },
      celebrate,
      playTap() {
        playSoftChime('tap');
      },
      destroy() {
        this.stop();
        canvasEl.removeEventListener('click', onClick);
      }
    };
  }

  root.MusePixelPets = {
    createPixelPetPlayground,
    CUTE_QUOTES
  };
})(globalThis);
