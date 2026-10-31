import { api, button, card, compact, confirmDialog, el, faces, failed, gameArt, icon, image, joinServer, link, loadFailure, longDate, message, pageHead, personTile, robloxUrl, rowSection, section, send, skeleton, state, tabs, thumbnails, timeAgo, toast, userNames } from './core.js';
import { itemDetails } from './market.js';
import { previewStage } from './stage.js';
import { openChatWith } from './social.js';

const IN_GAME = 2;

const person = id => state.names[id] || {};

async function presenceFor(ids) {
  if (!ids.length) return {};
  const { userPresences = [] } = await api('https://presence.roblox.com/v1/presence/users', { userIds: ids.map(Number) }).catch(() => ({}));
  return Object.fromEntries(userPresences.map(p => [p.userId, p]));
}

function friendRow(id, presence, actions) {
  const row = el('div', 'list-row');
  const open = link('list-main', `#/user/${id}`);
  const inGame = presence?.userPresenceType === IN_GAME;
  const text = el('span', 'list-text');
  text.append(el('strong', '', person(id).displayName || 'Roblox user'), el('span', inGame ? 'playing' : '', inGame ? presence.lastLocation || 'Playing' : `@${person(id).name || ''}`));
  open.append(image(state.faces[id], '', true), text);
  row.append(open);
  if (actions) row.append(actions);
  return row;
}

function friendsTab(userId) {
  const box = el('div', 'tab-body');
  const list = el('div', 'list-rows');
  const status = el('p', 'section-note', 'Loading friends…');
  const more = button('more', 'Show more friends');
  more.hidden = true;
  box.append(list, status, more);
  let cursor = '';
  const load = async () => {
    more.disabled = true;
    try {
      const page = await api(`https://friends.roblox.com/v1/users/${userId}/friends/find?limit=50&userSort=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      const ids = (page.PageItems || []).map(f => f.id);
      const [presence] = await Promise.all([presenceFor(ids), faces(ids), userNames(ids)]);
      list.append(...ids.map(id => friendRow(id, presence[id])));
      status.hidden = true;
      if (!list.children.length) {
        status.textContent = 'No friends yet.';
        status.hidden = false;
      }
      cursor = page.NextCursor || '';
      more.hidden = !cursor;
      more.disabled = false;
    } catch (err) {
      status.textContent = "Friends didn't load. Try again in a moment.";
      status.hidden = false;
      more.disabled = false;
      console.warn('[launcher] friends failed:', err.message);
    }
  };
  more.addEventListener('click', load);
  load();
  return box;
}

function requestsTab() {
  const box = el('div', 'tab-body');
  const list = el('div', 'list-rows');
  const status = el('p', 'section-note', 'Loading requests…');
  const more = button('more', 'Show more requests');
  more.hidden = true;
  box.append(list, status, more);
  let cursor = '';
  const load = async () => {
    more.disabled = true;
    try {
      const page = await api(`https://friends.roblox.com/v1/my/friends/requests?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      const items = page.data || [];
      const ids = items.map(r => r.id);
      await Promise.all([faces(ids), userNames(ids)]);
      for (const request of items) {
        const actions = el('div', 'row-actions');
        const accept = button('join', 'Accept');
        const decline = button('more', 'Decline');
        const row = friendRow(request.id, null, actions);
        const answer = async (path, done) => {
          accept.disabled = true;
          decline.disabled = true;
          try {
            await api(`https://friends.roblox.com/v1/users/${request.id}/${path}`, {});
            toast(done);
            row.remove();
          } catch (err) {
            accept.disabled = false;
            decline.disabled = false;
            failed("That didn't work.", err);
          }
        };
        accept.addEventListener('click', () => answer('accept-friend-request', 'Friend added'));
        decline.addEventListener('click', () => answer('decline-friend-request', 'Request declined'));
        actions.append(accept, decline);
        list.append(row);
      }
      status.hidden = true;
      if (!list.children.length) {
        status.textContent = 'No friend requests right now.';
        status.hidden = false;
      }
      cursor = page.nextPageCursor || '';
      more.hidden = !cursor;
      more.disabled = false;
    } catch (err) {
      status.textContent = "Requests didn't load. Try again in a moment.";
      status.hidden = false;
      more.disabled = false;
      console.warn('[launcher] requests failed:', err.message);
    }
  };
  more.addEventListener('click', load);
  load();
  return box;
}

function followTab(userId, kind) {
  const box = el('div', 'tab-body');
  const grid = el('div', 'people-grid');
  const status = el('p', 'section-note', 'Loading…');
  box.append(grid, status);
  (async () => {
    try {
      const page = await api(`https://friends.roblox.com/v1/users/${userId}/${kind}?limit=50&sortOrder=Desc`);
      const ids = (page.data || []).map(u => u.id);
      await Promise.all([faces(ids), userNames(ids)]);
      grid.append(...ids.map(id => personTile(id)));
      status.hidden = Boolean(ids.length);
      status.textContent = 'Nobody here yet.';
    } catch (err) {
      status.textContent = "This list didn't load. Try again in a moment.";
      console.warn('[launcher] follow list failed:', err.message);
    }
  })();
  return box;
}

export async function showFriends(root, { tab }, alive) {
  skeleton(root);
  try {
    const me = state.me || await api('https://users.roblox.com/v1/users/authenticated');
    if (!alive()) return;
    const entries = [
      ['Friends', () => friendsTab(me.id)],
      ['Requests', () => requestsTab()],
      ['Following', () => followTab(me.id, 'followings')],
      ['Followers', () => followTab(me.id, 'followers')],
    ];
    root.replaceChildren(pageHead('Friends'), tabs(entries, tab === 'requests' ? 1 : 0));
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showFriends(root, { tab }, alive));
  }
}

function friendButton(id, initial) {
  const node = button('play');
  let status = initial;
  const paint = () => {
    const labels = { Friends: 'Friends', RequestSent: 'Request sent', RequestReceived: 'Accept request', NotFriends: 'Add friend' };
    node.textContent = labels[status] || 'Add friend';
    node.className = status === 'Friends' || status === 'RequestSent' ? 'more' : 'play';
    node.disabled = status === 'RequestSent';
  };
  node.addEventListener('click', async () => {
    try {
      if (status === 'Friends') {
        if (!await confirmDialog('Remove friend?', `${person(id).displayName || 'This person'} will no longer be your friend.`, 'Remove friend', true)) return;
        await api(`https://friends.roblox.com/v1/users/${id}/unfriend`, {});
        status = 'NotFriends';
      } else if (status === 'RequestReceived') {
        await api(`https://friends.roblox.com/v1/users/${id}/accept-friend-request`, {});
        status = 'Friends';
      } else {
        await api(`https://friends.roblox.com/v1/users/${id}/request-friendship`, { friendshipOriginSourceType: 'UserProfile' });
        status = 'RequestSent';
      }
      paint();
    } catch (err) {
      failed("That didn't work.", err);
    }
  });
  paint();
  return node;
}

function gameFromV2(game) {
  return { universeId: game.id, rootPlaceId: game.rootPlace?.id, name: game.name };
}

function presenceLine(presence) {
  if (!presence) return null;
  const type = presence.userPresenceType;
  if (type === 2) return { text: presence.lastLocation ? `Playing ${presence.lastLocation}` : 'In a game', tone: 'playing' };
  if (type === 3) return { text: 'In Roblox Studio', tone: 'online' };
  if (type === 1) return { text: 'Online', tone: 'online' };
  return null;
}

function miniTile(href, art, label) {
  const tile = href ? link('mini labelled', href) : el('div', 'mini labelled');
  tile.append(image(art, '', true), el('span', '', label));
  return tile;
}

export async function showUser(root, { id }, alive) {
  skeleton(root);
  try {
    const isMe = String(state.me?.id) === String(id);
    const [user, friendsCount, followers, followings, body, status, follow, roles, favorites, created, badges, robloxBadges, wearing, blocked, history, presence, friendRows, collections] = await Promise.all([
      api(`https://users.roblox.com/v1/users/${id}`),
      api(`https://friends.roblox.com/v1/users/${id}/friends/count`).catch(() => ({})),
      api(`https://friends.roblox.com/v1/users/${id}/followers/count`).catch(() => ({})),
      api(`https://friends.roblox.com/v1/users/${id}/followings/count`).catch(() => ({})),
      thumbnails([{ key: 'body', request: { targetId: Number(id), type: 'Avatar', size: '720x720' } }]).catch(() => ({})),
      !isMe && state.me ? api(`https://friends.roblox.com/v1/users/${state.me.id}/friends/statuses?userIds=${id}`).catch(() => ({})) : {},
      !isMe ? api('https://friends.roblox.com/v1/user/following-exists', { targetUserIds: [Number(id)] }).catch(() => ({})) : {},
      api(`https://groups.roblox.com/v2/users/${id}/groups/roles`).catch(() => ({})),
      api(`https://games.roblox.com/v2/users/${id}/favorite/games?limit=12`).catch(() => ({})),
      api(`https://games.roblox.com/v2/users/${id}/games?limit=12`).catch(() => ({})),
      api(`https://badges.roblox.com/v1/users/${id}/badges?limit=12&sortOrder=Desc`).catch(() => ({})),
      api(`https://accountinformation.roblox.com/v1/users/${id}/roblox-badges`).catch(() => []),
      api(`https://avatar.roblox.com/v1/users/${id}/currently-wearing`).catch(() => ({})),
      !isMe ? api('https://apis.roblox.com/user-blocking-api/v1/users/get-blocked-users?count=50').catch(() => null) : null,
      api(`https://users.roblox.com/v1/users/${id}/username-history?limit=10&sortOrder=Desc`).catch(() => ({})),
      presenceFor([id]).catch(() => ({})),
      api(`https://friends.roblox.com/v1/users/${id}/friends/find?limit=12&userSort=1`).catch(() => ({})),
      api(`https://apis.roblox.com/showcases-api/v1/users/profile/robloxcollections-json?userId=${id}`).catch(() => []),
    ]);
    const favoriteGames = (favorites.data || []).map(gameFromV2);
    const createdGames = (created.data || []).map(gameFromV2);
    await gameArt(favoriteGames.concat(createdGames));
    const assetIds = wearing.assetIds || [];
    const groups = (roles.data || []).slice(0, 12);
    const friendIds = (friendRows.PageItems || []).map(row => row.id);
    const [assetThumbs, groupIcons, badgeIcons, wornDetails] = await Promise.all([
      thumbnails(assetIds.map(asset => ({ key: String(asset), request: { targetId: asset, type: 'Asset', size: '150x150' } }))).catch(() => ({})),
      thumbnails(groups.map(entry => ({ key: String(entry.group.id), request: { targetId: entry.group.id, type: 'GroupIcon', size: '150x150' } }))).catch(() => ({})),
      thumbnails((badges.data || []).map(entry => ({ key: String(entry.id), request: { targetId: entry.id, type: 'BadgeIcon', size: '150x150' } }))).catch(() => ({})),
      itemDetails(assetIds.map(asset => ({ itemType: 'Asset', id: asset }))).catch(() => []),
      faces(friendIds),
      userNames(friendIds),
    ]);
    if (!alive()) return;
    state.names[id] = { displayName: user.displayName, name: user.name, verified: user.hasVerifiedBadge };

    const avatarUrl = `https://thumbnails.roblox.com/v1/users/avatar-3d?userId=${id}`;
    const portrait = previewStage({
      src: body.body,
      alt: `${user.displayName}'s avatar`,
      source3d: (previous, viewer) => viewer.thumbnail3d(avatarUrl, previous),
      source2d: async () => body.body,
      quiet: true,
    });
    const stage = el('div', 'avatar-stage');
    stage.append(portrait.node);
    const wornNames = new Map(wornDetails.map(item => [item.id, item.name]));
    const shownWorn = assetIds.filter(asset => wornNames.has(asset));
    if (shownWorn.length) {
      const tray = el('section', 'wearing');
      tray.setAttribute('aria-label', 'Currently wearing');
      const row = el('div', 'wearing-row');
      row.append(...shownWorn.map(asset => {
        const tile = link('worn-tile', `#/item/Asset/${asset}`);
        tile.title = wornNames.get(asset);
        tile.setAttribute('aria-label', `View ${wornNames.get(asset)}`);
        tile.append(image(assetThumbs[asset], '', true));
        return tile;
      }));
      tray.append(el('h2', '', 'Wearing'), row);
      stage.append(tray);
    }

    const main = el('div', 'profile-main');
    const head = el('header', 'profile-title');
    const name = el('h1', '', user.displayName);
    if (user.hasVerifiedBadge) {
      const badge = icon('verified-mono', true);
      badge.setAttribute('aria-label', 'Verified');
      name.append(badge);
    }
    head.append(name, el('p', 'section-note', `@${user.name}`));
    const live = presenceLine(presence[id]);
    if (live) {
      const line = el('p', `profile-presence ${live.tone}`, live.text);
      head.append(line);
    }
    main.append(head);

    const actions = el('div', 'profile-actions');
    if (isMe) {
      actions.append(link('play', '#/avatar', 'Edit avatar'), link('more', '#/account', 'Edit account'));
    } else if (user.isBanned) {
      main.append(el('p', 'reason', 'This account is banned.'));
    } else {
      actions.append(friendButton(id, status.data?.[0]?.status || 'NotFriends'));
      const chat = button('more', 'Message');
      chat.addEventListener('click', async () => {
        try {
          await openChatWith(id);
        } catch (err) {
          failed("Chat didn't open.", err);
        }
      });
      actions.append(chat);
      const here = presence[id];
      if (here?.userPresenceType === 2 && here.gameId && here.rootPlaceId) {
        const join = button('more', 'Join');
        join.setAttribute('aria-label', `Join ${user.displayName}`);
        join.addEventListener('click', () => joinServer(here.placeId || here.rootPlaceId, here.gameId));
        actions.append(join);
      }
      let following = Boolean(follow.followings?.[0]?.isFollowing);
      const followButton = button('more', following ? 'Unfollow' : 'Follow');
      followButton.addEventListener('click', async () => {
        try {
          await api(`https://friends.roblox.com/v1/users/${id}/${following ? 'unfollow' : 'follow'}`, {});
          following = !following;
          followButton.textContent = following ? 'Unfollow' : 'Follow';
        } catch (err) {
          failed("That didn't work.", err);
        }
      });
      actions.append(followButton);
    }
    if (actions.children.length) main.append(actions);

    const counts = el('dl', 'profile-counts');
    for (const [label, value, href] of [['Friends', friendsCount.count, isMe ? '#/friends' : null], ['Followers', followers.count], ['Following', followings.count]]) {
      const item = el('div');
      item.append(el('dd', '', compact(value)), el('dt', '', label));
      if (href) {
        const anchor = link('', href);
        anchor.append(item);
        counts.append(anchor);
      } else {
        counts.append(item);
      }
    }
    main.append(counts);

    const about = el('dl', 'item-details');
    const pastNames = (history.data || []).map(entry => entry.name);
    if (user.description) {
      const row = el('div', 'item-description');
      row.append(el('dt', '', 'About'), el('dd', 'description', user.description));
      about.append(row);
    }
    for (const [label, value] of [['Joined', longDate(user.created)], ['Previous names', pastNames.join(', ')]]) {
      if (!value) continue;
      const row = el('div');
      row.append(el('dt', '', label), el('dd', '', value));
      about.append(row);
    }
    main.append(about);

    const links = el('div', 'item-social');
    const share = button('text-action');
    share.append(icon('chain-link'), 'Copy link');
    share.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(robloxUrl(`/users/${id}/profile`));
        toast('Link copied');
      } catch {
        toast("Couldn't copy the link.", true);
      }
    });
    links.append(share);
    if (!isMe) {
      const report = link('text-action', robloxUrl(`/abusereport/userprofile?id=${id}`));
      report.target = '_blank';
      report.rel = 'noopener';
      report.append(icon('flag'), 'Report');
      links.append(report);
      if (!user.isBanned) {
        let isBlocked = (blocked?.data?.blockedUserIds || []).includes(Number(id));
        const blockButton = button('text-action', isBlocked ? 'Unblock' : 'Block');
        blockButton.addEventListener('click', async () => {
          if (!isBlocked && !await confirmDialog(`Block ${user.displayName}?`, "They won't be able to message you or find you in chat.", 'Block', true)) return;
          try {
            await api(`https://apis.roblox.com/user-blocking-api/v1/users/${id}/${isBlocked ? 'unblock-user' : 'block-user'}`, {});
            isBlocked = !isBlocked;
            blockButton.textContent = isBlocked ? 'Unblock' : 'Block';
          } catch (err) {
            failed("That didn't work.", err);
          }
        });
        links.append(blockButton);
      }
    }
    main.append(links);

    if (friendIds.length) main.append(rowSection('Friends', '', friendIds.map(friend => personTile(friend)), null, 'row people-row'));
    if (Array.isArray(collections) && collections.length) {
      main.append(rowSection('Collections', '', collections.map(entry => miniTile(`#/item/Asset/${entry.id}`, entry.thumbnail?.url, entry.name)), null, 'row mini-row'));
    }
    if (favoriteGames.length) main.append(rowSection('Favorites', '', favoriteGames.map(card)));
    if (createdGames.length) main.append(rowSection('Creations', '', createdGames.map(card)));
    if (groups.length) main.append(rowSection('Communities', '', groups.map(entry => miniTile(`#/group/${entry.group.id}`, groupIcons[entry.group.id], entry.group.name)), null, 'row mini-row'));
    if (Array.isArray(robloxBadges) && robloxBadges.length) {
      const row = el('div', 'badge-row');
      for (const badge of robloxBadges) {
        const item = el('div', 'badge-item');
        item.append(image(badge.imageUrl, '', true), el('span', '', badge.name));
        row.append(item);
      }
      main.append(section('Roblox badges', '', row));
    }
    if (badges.data?.length) main.append(rowSection('Badges', '', badges.data.map(entry => miniTile(null, badgeIcons[entry.id], entry.displayName || entry.name)), null, 'row mini-row'));

    const layout = el('div', 'avatar-layout');
    layout.append(stage, main);
    root.replaceChildren(layout);
    portrait.start();
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showUser(root, { id }, alive));
  }
}

export async function showCommunities(root, params, alive) {
  skeleton(root);
  try {
    const me = state.me || await api('https://users.roblox.com/v1/users/authenticated');
    const { data = [] } = await api(`https://groups.roblox.com/v2/users/${me.id}/groups/roles`);
    const icons = await thumbnails(data.map(g => ({ key: String(g.group.id), request: { targetId: g.group.id, type: 'GroupIcon', size: '150x150' } }))).catch(() => ({}));
    if (!alive()) return;
    const grid = el('div', 'community-grid');
    for (const entry of data) {
      const tile = link('community', `#/group/${entry.group.id}`);
      const text = el('span', 'list-text');
      text.append(el('strong', '', entry.group.name), el('span', '', `${compact(entry.group.memberCount)} members, you're ${entry.role.name}`));
      tile.append(image(icons[entry.group.id], '', true), text);
      grid.append(tile);
    }
    if (!data.length) {
      message(root, "You aren't in any communities", 'Search above to find one to join.');
      return;
    }
    root.replaceChildren(pageHead('Communities', `You're in ${data.length}.`), grid);
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showCommunities(root, params, alive));
  }
}

export async function showGroup(root, { id }, alive) {
  skeleton(root);
  try {
    const [group, members, gamesPage, membership, iconMap] = await Promise.all([
      api(`https://groups.roblox.com/v1/groups/${id}`),
      api(`https://groups.roblox.com/v1/groups/${id}/users?limit=25&sortOrder=Desc`).catch(() => ({})),
      api(`https://games.roblox.com/v2/groups/${id}/gamesV2?accessFilter=Public&limit=25`).catch(() => ({})),
      api(`https://groups.roblox.com/v1/groups/${id}/membership`).catch(() => ({})),
      thumbnails([{ key: 'icon', request: { targetId: Number(id), type: 'GroupIcon', size: '420x420' } }]).catch(() => ({})),
    ]);
    const games = (gamesPage.data || []).map(gameFromV2);
    await gameArt(games);
    const people = (members.data || []).map(m => m.user);
    for (const user of people) state.names[user.userId] = { displayName: user.displayName, name: user.username, verified: user.hasVerifiedBadge };
    await faces(people.map(u => u.userId));
    if (!alive()) return;

    const head = el('header', 'profile-head');
    const portrait = el('div', 'portrait square');
    portrait.append(image(iconMap.icon, `${group.name} icon`));
    const info = el('div', 'profile-info');
    const name = el('h1', '', group.name);
    if (group.hasVerifiedBadge) {
      const badge = icon('verified-mono', true);
      badge.setAttribute('aria-label', 'Verified');
      name.append(badge);
    }
    info.append(name);
    const owner = group.owner ? `By ${group.owner.displayName}. ` : '';
    info.append(el('p', 'section-note', `${owner}${compact(group.memberCount)} members.`));
    if (group.description) {
      const description = el('p', 'description clipped', group.description);
      info.append(description);
    }
    const actions = el('div', 'actions');
    const inGroup = membership.userRole?.role && membership.userRole.role.rank > 0;
    if (inGroup) {
      info.append(el('p', 'section-note', `Your role: ${membership.userRole.role.name}.`));
      const leave = button('more', 'Leave');
      leave.addEventListener('click', async () => {
        if (!await confirmDialog(`Leave ${group.name}?`, 'You can rejoin later if the community is open.', 'Leave', true)) return;
        try {
          await send(`https://groups.roblox.com/v1/groups/${id}/users/${state.me.id}`, 'DELETE');
          toast('You left the community');
          showGroup(root, { id }, alive);
        } catch (err) {
          failed("That didn't work.", err);
        }
      });
      actions.append(leave);
    } else {
      const join = button('play', group.publicEntryAllowed ? 'Join community' : 'Request to join');
      join.addEventListener('click', async () => {
        join.disabled = true;
        try {
          await api(`https://groups.roblox.com/v1/groups/${id}/users`, {});
          toast(group.publicEntryAllowed ? 'You joined the community' : 'Request sent');
          showGroup(root, { id }, alive);
        } catch (err) {
          join.disabled = false;
          failed("That didn't work. Roblox may want a check you can only do on its site.", err);
        }
      });
      actions.append(join);
    }
    info.append(actions);
    head.append(portrait, info);
    const parts = [head];
    if (group.shout?.body) {
      const shout = el('div', 'shout');
      shout.append(el('p', '', group.shout.body), el('p', 'section-note', `${group.shout.poster?.displayName || 'Community'}, ${timeAgo(group.shout.updated)}`));
      parts.push(section('Shout', '', shout));
    }
    if (games.length) parts.push(rowSection('Experiences', '', games.map(card)));
    if (people.length) {
      const grid = el('div', 'people-grid');
      grid.append(...people.map(u => personTile(u.userId)));
      parts.push(section('Members', '', grid));
    }
    root.replaceChildren(...parts);
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showGroup(root, { id }, alive));
  }
}
