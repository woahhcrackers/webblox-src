import { api, button, el, failed, faces, icon, image, link, loadFailure, pageHead, skeleton, state, tabs, thumbnails, timeAgo, toast, userNames } from './core.js';

const CHAT = 'https://apis.roblox.com/platform-chat-api/v1';
const POLL_MS = 4000;
const ONE_TO_ONE = 'one_to_one';

async function findConversation(userId) {
  const { conversations = [] } = await api(`${CHAT}/create-conversations`, { conversations: [{ type: ONE_TO_ONE, participant_user_ids: [Number(userId)] }] });
  const id = conversations[0]?.id;
  if (!id) throw new Error('Roblox did not open a chat with this person.');
  return id;
}

export async function sendToUser(userId, content) {
  const conversationId = await findConversation(userId);
  await api(`${CHAT}/send-messages`, { conversation_id: conversationId, messages: [{ content }] });
}

export async function openChatWith(userId) {
  location.hash = `#/chat/${encodeURIComponent(await findConversation(userId))}`;
}

const conversationTitle = conversation => {
  if (conversation.type !== ONE_TO_ONE) return conversation.name || 'Group chat';
  const other = (conversation.participant_user_ids || []).find(id => String(id) !== String(state.me?.id));
  return conversation.user_data?.[other]?.combined_name || conversation.user_data?.[other]?.display_name || conversation.name || 'Chat';
};

function conversationRow(conversation, active) {
  const row = link('conversation', `#/chat/${encodeURIComponent(conversation.id)}`);
  if (active) row.setAttribute('aria-current', 'page');
  const other = (conversation.participant_user_ids || []).find(id => String(id) !== String(state.me?.id));
  const face = el('span', 'conversation-face');
  if (conversation.type === ONE_TO_ONE && state.faces[other]) face.append(image(state.faces[other], '', true));
  else face.append(icon(conversation.type === ONE_TO_ONE ? 'person' : 'two-people'));
  const text = el('span', 'list-text');
  text.append(el('strong', '', conversationTitle(conversation)), el('span', '', conversation.preview_message?.content || 'No messages yet'));
  row.append(face, text);
  if (conversation.unread_message_count) row.append(el('span', 'badge inline', String(conversation.unread_message_count)));
  return row;
}

function bubble(message, group) {
  const mine = String(message.sender_user_id) === String(state.me?.id);
  const node = el('div', `bubble${mine ? ' mine' : ''}`);
  if (!mine && group) node.append(el('span', 'bubble-name', state.names[message.sender_user_id]?.displayName || 'Member'));
  node.append(el('p', '', message.is_deleted ? 'Message removed' : message.content));
  node.append(el('time', '', timeAgo(message.created_at)));
  return node;
}

async function renderThread(pane, conversation, alive) {
  const group = conversation.type !== ONE_TO_ONE;
  const head = el('header', 'thread-head');
  const back = link('icon-button thread-back', '#/chat');
  back.setAttribute('aria-label', 'Back to chats');
  back.append(icon('chevron-large-left'));
  head.append(back, el('h2', '', conversationTitle(conversation)));
  const other = (conversation.participant_user_ids || []).find(id => String(id) !== String(state.me?.id));
  if (!group && other) head.append(link('text-action', `#/user/${other}`, 'View profile'));
  const list = el('div', 'thread');
  list.setAttribute('role', 'log');
  list.setAttribute('aria-live', 'polite');
  const form = el('form', 'composer');
  const input = el('input');
  input.placeholder = 'Message';
  input.setAttribute('aria-label', 'Message');
  input.maxLength = 300;
  input.autocomplete = 'off';
  const sendButton = el('button', 'join', 'Send');
  sendButton.type = 'submit';
  form.append(input, sendButton);
  pane.replaceChildren(head, list, form);

  let shown = new Set();
  const load = async () => {
    const { messages = [] } = await api(`${CHAT}/get-conversation-messages?conversation_id=${encodeURIComponent(conversation.id)}&pageSize=50`);
    const ordered = [...messages].reverse();
    if (group) await userNames(ordered.map(m => m.sender_user_id));
    if (!alive()) return;
    const fresh = ordered.filter(m => !shown.has(m.id));
    if (!fresh.length) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (!shown.size) list.replaceChildren();
    list.append(...fresh.map(m => bubble(m, group)));
    shown = new Set(ordered.map(m => m.id));
    if (atBottom || shown.size === ordered.length) list.scrollTop = list.scrollHeight;
    api(`${CHAT}/mark-conversations`, { conversation_ids: [conversation.id] }).catch(() => {});
  };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const content = input.value.trim();
    if (!content) return;
    input.value = '';
    sendButton.disabled = true;
    try {
      await api(`${CHAT}/send-messages`, { conversation_id: conversation.id, messages: [{ content }] });
      await load();
    } catch (err) {
      input.value = content;
      failed("Your message didn't send.", err);
    }
    sendButton.disabled = false;
    input.focus();
  });
  try {
    await load();
    if (!shown.size) list.replaceChildren(el('p', 'section-note thread-empty', 'No messages yet. Say hi.'));
  } catch (err) {
    list.replaceChildren(el('p', 'section-note thread-empty', "Messages didn't load. Try again in a moment."));
    console.warn('[launcher] thread failed:', err.message);
  }
  const timer = setInterval(() => {
    if (!alive()) return clearInterval(timer);
    if (document.visibilityState === 'visible') load().catch(() => {});
  }, POLL_MS);
}

export async function showChat(root, { id }, alive) {
  skeleton(root);
  try {
    const me = state.me || await api('https://users.roblox.com/v1/users/authenticated');
    state.me = state.me || { id: me.id, name: me.displayName || me.name };
    const metadata = await api(`${CHAT}/metadata`).catch(() => ({}));
    if (metadata.isChatEnabled === false) {
      root.replaceChildren(el('p', 'section-note', 'Chat is turned off for this account. You can change that in Settings.'));
      return;
    }
    const list = el('div', 'conversation-list');
    const status = el('p', 'section-note', 'Loading chats…');
    list.append(status);
    const pane = el('section', 'chat-pane');
    pane.append(el('p', 'section-note thread-empty', 'Pick a chat to read it.'));
    const shell = el('div', `chat-layout${id ? ' viewing' : ''}`);
    shell.append(list, pane);
    root.replaceChildren(shell);

    const collected = [];
    let cursor = '';
    const more = button('more', 'Show more chats');
    const loadPage = async () => {
      more.disabled = true;
      const page = await api(`${CHAT}/get-user-conversations?include_user_data=true&pageSize=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      const items = page.conversations || [];
      collected.push(...items);
      await faces(items.flatMap(c => (c.participant_user_ids || []).filter(p => String(p) !== String(state.me.id)).slice(0, 1)));
      if (!alive()) return;
      status.remove();
      more.remove();
      list.append(...items.map(c => conversationRow(c, c.id === id)));
      cursor = page.next_cursor || '';
      if (cursor) list.append(more);
      if (!collected.length) list.append(el('p', 'section-note', 'No chats yet. Open a profile and press Message.'));
      more.disabled = false;
    };
    more.addEventListener('click', () => loadPage().catch(err => failed("Chats didn't load.", err)));
    await loadPage();
    if (!id || !alive()) return;
    let conversation = collected.find(c => c.id === id);
    if (!conversation) {
      const result = await api(`${CHAT}/get-conversations?conversation_ids=${encodeURIComponent(id)}&include_user_data=true`);
      conversation = result.conversations?.[0];
    }
    if (conversation) renderThread(pane, conversation, alive);
    else pane.replaceChildren(el('p', 'section-note thread-empty', "That chat couldn't be opened."));
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showChat(root, { id }, alive));
  }
}

function notificationText(item) {
  const visual = item.content?.states?.default?.visualItems || {};
  const body = visual.textBody?.[0];
  return { title: body?.title?.text, text: body?.label?.text || item.content?.notificationType || 'Notification', thumb: visual.thumbnail?.[0] };
}

const THUMB_TYPES = { UserId: ['AvatarHeadShot', '150x150'], User: ['AvatarHeadShot', '150x150'], AssetId: ['Asset', '150x150'], Asset: ['Asset', '150x150'], GroupId: ['GroupIcon', '150x150'], Group: ['GroupIcon', '150x150'], UniverseId: ['GameIcon', '150x150'], Universe: ['GameIcon', '150x150'], GameIcon: ['GameIcon', '150x150'], BadgeId: ['BadgeIcon', '150x150'] };

function notificationsTab() {
  const box = el('div', 'tab-body');
  const list = el('div', 'list-rows');
  const status = el('p', 'section-note', 'Loading notifications…');
  box.append(list, status);
  (async () => {
    try {
      const items = await api('https://notifications.roblox.com/v2/stream-notifications/get-recent?limit=30');
      const parsed = items.map(item => ({ item, ...notificationText(item) }));
      const requests = parsed.map((p, index) => {
        const type = THUMB_TYPES[p.thumb?.idType];
        return type && p.thumb.id ? { key: String(index), request: { targetId: Number(p.thumb.id), type: type[0], size: type[1] } } : null;
      }).filter(Boolean);
      const images = await thumbnails(requests).catch(() => ({}));
      parsed.forEach((p, index) => {
        const row = el('div', `list-row${p.item.isInteracted ? '' : ' unread'}`);
        const text = el('span', 'list-text');
        if (p.title) text.append(el('strong', '', p.title));
        text.append(el('span', p.title ? '' : 'strong-line', p.text), el('span', 'list-time', timeAgo(p.item.eventDate || p.item.timestamp)));
        const picture = images[index] ? image(images[index], '', true) : el('span', 'list-icon');
        if (!images[index]) picture.append(icon('bell'));
        row.append(picture, text);
        list.append(row);
      });
      status.hidden = Boolean(parsed.length);
      status.textContent = 'No notifications yet.';
      api('https://notifications.roblox.com/v2/stream-notifications/clear-unread', {}).catch(() => {});
    } catch (err) {
      status.textContent = "Notifications didn't load. Try again in a moment.";
      console.warn('[launcher] notifications failed:', err.message);
    }
  })();
  return box;
}

function messagesTab(kind) {
  const box = el('div', 'tab-body');
  const list = el('div', 'list-rows');
  const status = el('p', 'section-note', 'Loading messages…');
  const more = button('more', 'Show more');
  more.hidden = true;
  box.append(list, status, more);
  let page = 0;
  const load = async () => {
    more.disabled = true;
    try {
      const result = await api(`https://privatemessages.roblox.com/v1/messages?messageTab=${kind}&pageNumber=${page}&pageSize=20`);
      const items = result.collection || [];
      for (const message of items) {
        const row = el('details', `message-row${message.isRead ? '' : ' unread'}`);
        const summary = el('summary');
        const text = el('span', 'list-text');
        const who = kind === 'sent' ? `To ${message.recipient?.displayName}` : message.sender?.displayName;
        text.append(el('strong', '', message.subject || '(No subject)'), el('span', '', `${who}, ${timeAgo(message.created)}`));
        summary.append(text);
        const body = el('div', 'message-body');
        body.append(el('p', 'description', message.body));
        const actions = el('div', 'actions');
        if (kind === 'inbox' || kind === 'archive') {
          const archive = button('more', kind === 'inbox' ? 'Archive' : 'Move to inbox');
          archive.addEventListener('click', async () => {
            try {
              await api(`https://privatemessages.roblox.com/v1/messages/${kind === 'inbox' ? 'archive' : 'unarchive'}`, { messageIds: [message.id] });
              row.remove();
              toast(kind === 'inbox' ? 'Archived' : 'Moved to inbox');
            } catch (err) {
              failed("That didn't work.", err);
            }
          });
          actions.append(archive);
        }
        body.append(actions);
        row.addEventListener('toggle', () => {
          if (row.open && !message.isRead) {
            message.isRead = true;
            row.classList.remove('unread');
            api('https://privatemessages.roblox.com/v1/messages/mark-read', { messageIds: [message.id] }).catch(() => {});
          }
        });
        row.append(summary, body);
        list.append(row);
      }
      status.hidden = Boolean(list.children.length);
      status.textContent = 'Nothing here.';
      page += 1;
      more.hidden = page >= (result.totalPages || 0);
      more.disabled = false;
    } catch (err) {
      status.textContent = "Messages didn't load. Try again in a moment.";
      status.hidden = false;
      more.disabled = false;
      console.warn('[launcher] messages failed:', err.message);
    }
  };
  more.addEventListener('click', load);
  load();
  return box;
}

export async function showNotifications(root, { tab }) {
  state.counts.notifications = 0;
  root.replaceChildren(pageHead('Notifications'), tabs([
    ['Notifications', () => notificationsTab()],
    ['Inbox', () => messagesTab('inbox')],
    ['Sent', () => messagesTab('sent')],
    ['Archive', () => messagesTab('archive')],
  ], tab === 'messages' ? 1 : 0));
}
