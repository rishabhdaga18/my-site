// Nav scroll state
const nav = document.querySelector('.nav');
window.addEventListener('scroll', () => {
  nav.classList.toggle('scrolled', window.scrollY > 40);
}, { passive: true });

// Scroll-triggered reveals
const observer = new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      entry.target.classList.add('visible');
      observer.unobserve(entry.target);
    }
  });
}, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

document.querySelectorAll('.reveal').forEach(el => observer.observe(el));

// Hero reveals on load
window.addEventListener('load', () => {
  document.querySelectorAll('.hero .reveal').forEach(el => {
    setTimeout(() => el.classList.add('visible'), 100);
  });
});

/* =========================================================
   CHAT + PROPOSAL WIDGETS
   Two independent widgets sharing UI helpers.
   ========================================================= */
(() => {
  const widget = document.getElementById('chat-widget');
  const launcherGroup = document.getElementById('launcher-group');
  if (!widget || !launcherGroup) return;

  const qa = {
    kind: 'qa',
    launcher: document.getElementById('chat-launcher'),
    panel: document.getElementById('chat-panel'),
    closeBtn: document.getElementById('chat-close'),
    form: document.getElementById('chat-form'),
    input: document.getElementById('chat-input'),
    sendBtn: document.getElementById('chat-send'),
    log: document.getElementById('chat-log'),
    conversation: [],
    complete: false,
    started: true
  };

  const proposal = {
    kind: 'proposal',
    launcher: document.getElementById('proposal-launcher'),
    panel: document.getElementById('proposal-panel'),
    closeBtn: document.getElementById('proposal-close'),
    form: document.getElementById('proposal-form'),
    input: document.getElementById('proposal-input'),
    sendBtn: document.getElementById('proposal-send'),
    log: document.getElementById('proposal-log'),
    progressFill: document.getElementById('proposal-progress-fill'),
    progressNum: document.getElementById('proposal-step-num'),
    progressText: document.getElementById('proposal-progress-text'),
    conversation: [],
    complete: false,
    started: false,
    step: 1
  };

  if (!qa.launcher || !qa.panel || !proposal.launcher || !proposal.panel) return;

  let openWidget = null;

  function openPanel(w) {
    if (openWidget && openWidget !== w) closePanel(openWidget, /* instant */ true);
    w.panel.hidden = false;
    widget.classList.add('open');
    w.launcher.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => {
      w.panel.classList.add('visible');
      if (!w.input.disabled) w.input.focus();
    });
    openWidget = w;

    if (w.kind === 'proposal' && !w.started) {
      w.started = true;
      kickoffProposal(w);
    }
  }

  function closePanel(w, instant) {
    w.panel.classList.remove('visible');
    w.launcher.setAttribute('aria-expanded', 'false');
    const hide = () => { w.panel.hidden = true; };
    if (instant) hide();
    else setTimeout(hide, 220);
    if (openWidget === w) {
      openWidget = null;
      widget.classList.remove('open');
    }
  }

  function appendMessage(log, role, text) {
    const wrap = document.createElement('div');
    wrap.className = role === 'user' ? 'chat-msg chat-msg-user' : 'chat-msg chat-msg-bot';
    if (role === 'assistant') {
      const dot = document.createElement('span');
      dot.className = 'chat-dot';
      wrap.appendChild(dot);
    }
    const txt = document.createElement('span');
    txt.className = 'chat-text' + (role === 'assistant' ? ' reply' : '');
    txt.textContent = text;
    wrap.appendChild(txt);
    log.appendChild(wrap);
    log.scrollTop = log.scrollHeight;
  }

  function appendTyping(log) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-msg chat-msg-bot chat-typing';
    wrap.innerHTML =
      '<span class="chat-dot"></span>' +
      '<span class="chat-text reply">' +
      '<span class="typing-dot"></span>' +
      '<span class="typing-dot"></span>' +
      '<span class="typing-dot"></span>' +
      '</span>';
    log.appendChild(wrap);
    log.scrollTop = log.scrollHeight;
    return wrap;
  }

  async function callChat(messages) {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages })
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).error || ''; } catch {}
      throw new Error(detail || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function updateProgress(w, step) {
    if (w.kind !== 'proposal') return;
    const clamped = Math.max(1, Math.min(4, step));
    w.step = clamped;
    const pct = (clamped / 4) * 100;
    if (w.progressFill) w.progressFill.style.width = pct + '%';
    if (w.progressNum) w.progressNum.textContent = String(clamped);
  }

  async function finishProposal(w, data) {
    w.complete = true;
    w.input.disabled = true;
    w.sendBtn.disabled = true;
    if (w.progressFill) w.progressFill.style.width = '100%';
    if (w.progressNum) w.progressNum.textContent = '4';
    if (w.progressText) w.progressText.textContent = 'Complete';
    if (w.panel) w.panel.classList.add('proposal-complete');

    try {
      await fetch('/api/generate-proposal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intake_data: data || null,
          conversation: w.conversation
        })
      });
    } catch (err) {
      console.warn('generate-proposal call failed:', err);
    }
  }

  async function kickoffProposal(w) {
    const trigger = "I'd like to get a proposal.";
    w.conversation.push({ role: 'user', content: trigger });
    w.input.disabled = true;
    w.sendBtn.disabled = true;
    const typingEl = appendTyping(w.log);

    try {
      const data = await callChat(w.conversation);
      typingEl.remove();
      const reply = data.reply || '(no reply)';
      appendMessage(w.log, 'assistant', reply);
      w.conversation.push({ role: 'assistant', content: reply });
      if (typeof data.intake_step === 'number') updateProgress(w, data.intake_step);
      if (data.intake_complete) {
        await finishProposal(w, data.intake_data);
        return;
      }
    } catch (err) {
      typingEl.remove();
      appendMessage(
        w.log,
        'assistant',
        `Sorry — something went wrong (${err.message}). Try again, or email rishabhdaga@gmail.com.`
      );
    } finally {
      if (!w.complete) {
        w.input.disabled = false;
        w.sendBtn.disabled = false;
        if (openWidget === w) w.input.focus();
      }
    }
  }

  function handleSubmit(w) {
    return async (e) => {
      e.preventDefault();
      if (w.complete) return;
      const text = w.input.value.trim();
      if (!text) return;
      w.input.value = '';
      w.input.disabled = true;
      w.sendBtn.disabled = true;

      appendMessage(w.log, 'user', text);
      w.conversation.push({ role: 'user', content: text });
      const typingEl = appendTyping(w.log);

      try {
        const data = await callChat(w.conversation);
        typingEl.remove();
        const reply = data.reply || '(no reply)';
        appendMessage(w.log, 'assistant', reply);
        w.conversation.push({ role: 'assistant', content: reply });
        if (w.kind === 'proposal' && typeof data.intake_step === 'number') {
          updateProgress(w, data.intake_step);
        }
        if (w.kind === 'proposal' && data.intake_complete) {
          await finishProposal(w, data.intake_data);
          return;
        }
      } catch (err) {
        typingEl.remove();
        appendMessage(
          w.log,
          'assistant',
          `Sorry — something went wrong (${err.message}). Try again, or email rishabhdaga@gmail.com.`
        );
      } finally {
        if (!w.complete) {
          w.input.disabled = false;
          w.sendBtn.disabled = false;
          if (openWidget === w) w.input.focus();
        }
      }
    };
  }

  // Wire up launchers
  qa.launcher.addEventListener('click', () => {
    if (openWidget === qa) closePanel(qa);
    else openPanel(qa);
  });
  proposal.launcher.addEventListener('click', () => {
    if (openWidget === proposal) closePanel(proposal);
    else openPanel(proposal);
  });

  qa.closeBtn.addEventListener('click', () => closePanel(qa));
  proposal.closeBtn.addEventListener('click', () => closePanel(proposal));

  qa.form.addEventListener('submit', handleSubmit(qa));
  proposal.form.addEventListener('submit', handleSubmit(proposal));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openWidget) closePanel(openWidget);
  });

  // In-card CTA on the tools section opens the Q&A widget
  const inCardCta = document.querySelector('[data-open-chat]');
  if (inCardCta) {
    inCardCta.addEventListener('click', (e) => {
      e.preventDefault();
      openPanel(qa);
    });
  }
})();
