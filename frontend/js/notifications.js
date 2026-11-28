/* ==========================================================================
   notifications.js — Shared Web Notification Bell, Inbox Modal & Remind Helper
   Works on both dashboard.html and group.html alongside api.js and helpers.js.
   ========================================================================== */
(function () {
  if (typeof getToken !== 'function' || !getToken()) return;

  let unreadCount = 0;
  let notifications = [];
  let isLoading = false;
  let modalLastFocus = null;
  let lastFetchMs = 0;

  function formatDurationLabel(ageDays) {
    const d = Number(ageDays) || 0;
    if (d >= 30) {
      const m = Math.floor(d / 30);
      return m === 1 ? '1 month' : `${m} months`;
    }
    if (d >= 15) return '15+ days';
    return `${d} days`;
  }

  function formatRelativeTime(iso) {
    try {
      const date = new Date(iso);
      const diffMs = Date.now() - date.getTime();
      const mins = Math.floor(diffMs / 60000);
      const hrs = Math.floor(mins / 60);
      const days = Math.floor(hrs / 24);
      if (mins < 1) return 'Just now';
      if (mins < 60) return `${mins}m ago`;
      if (hrs < 24) return `${hrs}h ago`;
      if (days === 1) return 'Yesterday';
      if (days < 7) return `${days}d ago`;
      return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    } catch {
      return '';
    }
  }

  function getTypeIcon(type) {
    switch (type) {
      case 'expense_added': return '💸';
      case 'expense_updated': return '✏️';
      case 'payment_received': return '💰';
      case 'payment_claim': return '📬';
      case 'payment_confirmed': return '✅';
      case 'payment_rejected': return '❌';
      case 'debt_reminder': return '⏰';
      default: return '🔔';
    }
  }

  function updateBellBadge(count) {
    unreadCount = Math.max(0, Number(count) || 0);
    const badge = document.getElementById('notifUnreadBadge');
    const bell = document.getElementById('notifBellBtn');
    if (badge) {
      if (unreadCount > 0) {
        badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
        badge.style.display = 'inline-flex';
      } else {
        badge.textContent = '0';
        badge.style.display = 'none';
      }
    }
    if (bell) {
      bell.setAttribute(
        'aria-label',
        unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'
      );
    }
    const modalCount = document.getElementById('notifModalCountBadge');
    const markAllBtn = document.getElementById('notifMarkAllBtn');
    if (modalCount) {
      modalCount.textContent = `${unreadCount} new`;
      modalCount.style.display = unreadCount > 0 ? 'inline-flex' : 'none';
    }
    if (markAllBtn) {
      markAllBtn.style.display = unreadCount > 0 ? 'inline-flex' : 'none';
    }
  }

  function ensureModalExists() {
    let modal = document.getElementById('notificationInboxModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'notificationInboxModal';
    modal.className = 'modal-backdrop modern-modal-backdrop';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'notifInboxTitle');
    modal.innerHTML = `
      <div class="modal modern-modal notif-modal-card">
        <div class="modal-header notif-modal-header">
          <div class="notif-modal-title-wrap">
            <h2 id="notifInboxTitle">Notifications</h2>
            <span id="notifModalCountBadge" class="notif-new-pill" style="display: none;">0 new</span>
          </div>
          <div class="notif-modal-header-actions">
            <button type="button" id="notifMarkAllBtn" class="btn btn-ghost notif-mark-all-btn" style="display: none;">Mark all read</button>
            <button type="button" id="notifCloseBtn" class="close-modal" aria-label="Close notifications">×</button>
          </div>
        </div>
        <div id="notifModalBody" class="notif-modal-body">
          <div class="notif-empty-state">Loading notifications...</div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    document.getElementById('notifCloseBtn')?.addEventListener('click', closeModal);
    document.getElementById('notifMarkAllBtn')?.addEventListener('click', markAllAsRead);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal.classList.contains('open')) {
        closeModal();
      }
    });

    return modal;
  }

  function renderModalBody() {
    const body = document.getElementById('notifModalBody');
    if (!body) return;

    if (isLoading && notifications.length === 0) {
      body.innerHTML = `<div class="notif-empty-state"><span class="fx-spinner"></span><p>Loading notifications...</p></div>`;
      return;
    }

    if (!notifications.length) {
      body.innerHTML = `
        <div class="notif-empty-state">
          <div class="notif-empty-icon">🔕</div>
          <strong>No notifications yet</strong>
          <p>Debt reminders (15 days &amp; 1 month), shared expenses, and payment updates will show up here.</p>
        </div>
      `;
      return;
    }

    body.innerHTML = `
      <div class="notif-list">
        ${notifications
          .map((n) => {
            const safeTitle = typeof escapeHtml === 'function' ? escapeHtml(n.title || '') : (n.title || '');
            const safeBody = typeof escapeHtml === 'function' ? escapeHtml(n.body || '') : (n.body || '');
            const icon = getTypeIcon(n.type);
            const rel = formatRelativeTime(n.createdAt);
            return `
              <button
                type="button"
                class="notif-row ${n.isRead ? '' : 'unread'}"
                data-notif-id="${n.id}"
              >
                <span class="notif-row-icon" aria-hidden="true">${icon}</span>
                <span class="notif-row-content">
                  <span class="notif-row-top">
                    <strong class="notif-row-title">${safeTitle}</strong>
                    <span class="notif-row-time">${rel}</span>
                  </span>
                  <span class="notif-row-body">${safeBody}</span>
                </span>
                ${n.isRead ? '' : '<span class="notif-unread-dot" aria-label="Unread"></span>'}
              </button>
            `;
          })
          .join('')}
      </div>
    `;

    body.querySelectorAll('.notif-row').forEach((row) => {
      row.addEventListener('click', () => {
        const id = row.getAttribute('data-notif-id');
        const item = notifications.find((n) => n.id === id);
        if (item) handleNotificationClick(item);
      });
    });
  }

  async function handleNotificationClick(item) {
    if (!item.isRead) {
      item.isRead = true;
      updateBellBadge(Math.max(0, unreadCount - 1));
      renderModalBody();
      try {
        const res = await api(`/notifications/${item.id}/read`, { method: 'PATCH' });
        if (typeof res?.unreadCount === 'number') {
          updateBellBadge(res.unreadCount);
        }
      } catch (err) {
        console.warn('Failed to mark notification read:', err?.message);
      }
    }

    const groupId = item.data?.groupId;
    if (groupId) {
      closeModal();
      const intentId = item.data?.intentId || item.data?.paymentId;
      let target = `/group.html?id=${encodeURIComponent(groupId)}`;
      if (item.type === 'payment_claim' && intentId) {
        target += `&claimIntentId=${encodeURIComponent(intentId)}`;
      }
      window.location.href = target;
    }
  }

  async function markAllAsRead() {
    if (unreadCount === 0) return;
    notifications = notifications.map((n) => ({ ...n, isRead: true }));
    updateBellBadge(0);
    renderModalBody();
    try {
      await api('/notifications/read-all', { method: 'PATCH' });
    } catch (err) {
      console.warn('Mark all read failed:', err?.message);
      fetchNotifications(false);
    }
  }

  async function fetchNotifications(showLoading = false) {
    if (showLoading) {
      isLoading = true;
      renderModalBody();
    }
    try {
      const res = await api('/notifications?limit=40');
      lastFetchMs = Date.now();
      notifications = Array.isArray(res?.notifications) ? res.notifications : [];
      updateBellBadge(res?.unreadCount || 0);
    } catch (err) {
      console.warn('Failed to load notifications:', err?.message);
      const body = document.getElementById('notifModalBody');
      if (body && !notifications.length) {
        body.innerHTML = `<div class="notif-empty-state"><p>Could not load notifications right now.</p></div>`;
      }
    } finally {
      isLoading = false;
      renderModalBody();
    }
  }

  function openModal() {
    const modal = ensureModalExists();
    modalLastFocus = document.activeElement;
    modal.classList.add('open');
    document.body.classList.add('modal-open');
    fetchNotifications(true);
    setTimeout(() => {
      document.getElementById('notifCloseBtn')?.focus();
    }, 50);
  }

  function closeModal() {
    const modal = document.getElementById('notificationInboxModal');
    if (!modal) return;
    modal.classList.remove('open');
    if (!document.querySelector('.modal-backdrop.open')) {
      document.body.classList.remove('modal-open');
    }
    if (typeof restoreFocusSafe === 'function') {
      restoreFocusSafe(modalLastFocus);
    }
  }

  async function sendManualReminder(groupId, debtorId, buttonEl) {
    if (!groupId || !debtorId) return;
    const origText = buttonEl ? buttonEl.textContent : '';
    if (buttonEl) {
      buttonEl.disabled = true;
      buttonEl.textContent = 'Sending...';
    }
    try {
      const res = await api('/notifications/reminders/manual', {
        method: 'POST',
        body: JSON.stringify({ groupId, debtorId }),
      });
      if (buttonEl) {
        buttonEl.textContent = '✓ Reminded';
        buttonEl.classList.add('reminded');
        buttonEl.title = 'Reminder sent';
      }
      if (window.FX) {
        window.FX.toast(res?.message || 'Debt reminder sent!');
      } else {
        alert(res?.message || 'Debt reminder sent!');
      }
    } catch (err) {
      const msg = err?.message || 'Could not send reminder';
      if (buttonEl) {
        if (err?.status === 429) {
          buttonEl.textContent = '✓ Reminded';
          buttonEl.classList.add('reminded');
          buttonEl.title = msg;
        } else {
          buttonEl.disabled = false;
          buttonEl.textContent = origText;
        }
      }
      if (window.FX) {
        window.FX.toast(msg, true);
      } else {
        alert(msg);
      }
    }
  }

  window.LendLocalNotifications = {
    refreshBadge: () => fetchNotifications(false),
    openModal,
    closeModal,
    sendManualReminder,
    formatDurationLabel,
  };

  window.addEventListener('DOMContentLoaded', () => {
    const bellBtn = document.getElementById('notifBellBtn');
    if (bellBtn) {
      bellBtn.addEventListener('click', openModal);
      fetchNotifications(false);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastFetchMs > 2 * 60 * 1000) {
      if (document.getElementById('notifBellBtn')) {
        fetchNotifications(false);
      }
    }
  });
})();
