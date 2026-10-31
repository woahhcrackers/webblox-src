import { api, button, card, compact, confirmDialog, el, faces, failed, gameArt, hiddenGames, icon, image, joinPrivate, joinServer, link, loadFailure, longDate, play, rememberGame, robloxUrl, rowSection, send, setGameHidden, skeleton, state, tabs, thumbnails, toast, userNames } from './core.js';
import { sendToUser } from './social.js';
import { renderXboxGame } from './xbox-game.js';

const IMAGE_WAIT_MS = 400;

const ROBUX_CURRENCY = 1;

function aboutTab(info, guide, voice) {
  const box = el('div', 'tab-body');
  if (info.description) {
    const description = el('p', 'description clipped', info.description);
    const more = button('link-button', 'Read more');
    more.hidden = true;
    more.addEventListener('click', () => {
      description.classList.remove('clipped');
      more.hidden = true;
    });
    box.append(description, more);
    requestAnimationFrame(() => {
      if (description.scrollHeight > description.clientHeight + 2) more.hidden = false;
    });
  }
  const age = guide?.ageRecommendationDetails?.summary?.ageRecommendation;
  const facts = [
    ['Playing', compact(info.playing)],
    ['Visits', compact(info.visits)],
    ['Favorites', compact(info.favoritedCount)],
    ['Server size', info.maxPlayers],
    ['Genre', [info.genre_l1, info.genre_l2].filter(Boolean).join(', ') || info.genre],
    ['Maturity', age?.displayName],
    ['Voice chat', voice ? (voice.isUniverseEnabledForVoice ? 'Supported' : 'Not supported') : null],
    ['Camera', voice ? (voice.isUniverseEnabledForAvatarVideo ? 'Supported' : 'Not supported') : null],
    ['Created', longDate(info.created)],
    ['Updated', longDate(info.updated)],
  ];
  const list = el('dl', 'facts');
  for (const [name, value] of facts) {
    if (!value) continue;
    const row = el('div');
    row.append(el('dt', '', name), el('dd', '', String(value)));
    list.append(row);
  }
  box.append(list);
  const descriptors = (guide?.ageRecommendationDetails?.descriptorUsages || []).filter(d => d.contains && d.descriptor?.displayName).map(d => d.descriptor.displayName);
  if (descriptors.length) box.append(el('p', 'section-note', `Contains: ${descriptors.join(', ')}`));
  return box;
}

async function buyPass(pass, row) {
  const yes = await confirmDialog(`Buy ${pass.displayName || pass.name}?`, `This spends ${compact(pass.price)} Robux. You have ${compact(state.robux)}.`, `Spend ${compact(pass.price)} Robux`);
  if (!yes) return;
  row.disabled = true;
  try {
    const result = await api(`https://economy.roblox.com/v1/purchases/products/${pass.productId}`, { expectedCurrency: ROBUX_CURRENCY, expectedPrice: pass.price, expectedSellerId: pass.creator?.creatorId });
    if (result.purchased === false) throw new Error(result.errorMsg || result.reason || 'Roblox declined the purchase.');
    row.replaceWith(el('p', 'pass-price', 'Owned'));
    toast('Pass purchased');
  } catch (err) {
    row.disabled = false;
    failed('The purchase failed.', err);
  }
}

function storeTab(universeId) {
  const box = el('div', 'tab-body');
  box.append(el('p', 'section-note', 'Loading passes…'));
  (async () => {
    try {
      const { gamePasses = [] } = await api(`https://apis.roblox.com/game-passes/v1/universes/${universeId}/game-passes?passView=Full&pageSize=50`);
      if (!gamePasses.length) {
        box.replaceChildren(el('p', 'section-note', "This game doesn't sell any passes."));
        return;
      }
      const icons = await thumbnails(gamePasses.map(p => ({ key: String(p.id), request: { targetId: p.id, type: 'GamePass', size: '150x150' } }))).catch(() => ({}));
      const grid = el('div', 'passes');
      for (const pass of gamePasses) {
        const item = el('article', 'pass');
        const text = el('div', 'pass-text');
        text.append(el('h3', '', pass.displayName || pass.name));
        if (pass.isOwned) text.append(el('p', 'pass-price', 'Owned'));
        else if (pass.isForSale && pass.price !== null) {
          const buy = button('buy', `${compact(pass.price)} Robux`);
          buy.addEventListener('click', () => buyPass(pass, buy));
          text.append(buy);
        } else text.append(el('p', 'pass-price', 'Not for sale'));
        item.append(image(icons[pass.id], '', true), text);
        grid.append(item);
      }
      box.replaceChildren(grid);
    } catch (err) {
      box.replaceChildren(el('p', 'section-note', "Passes didn't load. Try again in a moment."));
      console.warn('[launcher] store failed:', err.message);
    }
  })();
  return box;
}

function serverRow(server, label, onJoin) {
  const row = el('div', 'server');
  const text = el('div', 'server-text');
  text.append(el('strong', '', label));
  const extra = [server.ping ? `${server.ping} ms ping` : '', server.owner ? `Owner: ${server.owner.displayName}` : ''].filter(Boolean).join('. ');
  if (extra) text.append(el('span', '', extra));
  const meter = el('span', 'meter');
  const fill = el('span');
  fill.style.width = `${server.maxPlayers ? Math.min(100, (server.playing / server.maxPlayers) * 100) : 0}%`;
  meter.append(fill);
  const join = button('join', 'Join');
  join.setAttribute('aria-label', `Join ${label}`);
  join.addEventListener('click', onJoin);
  row.append(text, meter, join);
  return row;
}

function serversTab(placeId, kind) {
  const box = el('div', 'tab-body');
  const list = el('div', 'servers');
  const status = el('p', 'section-note', 'Loading servers…');
  const more = button('more', 'Show more servers');
  more.hidden = true;
  box.append(list, status, more);
  let cursor = '';
  const load = async () => {
    more.disabled = true;
    try {
      const url = kind === 'private'
        ? `https://games.roblox.com/v1/games/${placeId}/private-servers?limit=25`
        : `https://games.roblox.com/v1/games/${placeId}/servers/Public?limit=25&sortOrder=Desc`;
      const page = await api(`${url}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      status.hidden = true;
      for (const server of page.data || []) {
        if (kind === 'private') {
          if (!server.accessCode) continue;
          list.append(serverRow(server, `${server.name || 'Private server'}, ${server.playing} of ${server.maxPlayers} players`, () => joinPrivate(placeId, server.accessCode)));
        } else {
          list.append(serverRow(server, `${server.playing} of ${server.maxPlayers} players`, () => joinServer(placeId, server.id)));
        }
      }
      if (!list.children.length) {
        status.textContent = kind === 'private' ? "You don't have any private servers for this game." : 'No public servers are running right now. Press Play to start one.';
        status.hidden = false;
      }
      cursor = page.nextPageCursor || '';
      more.hidden = !cursor;
      more.disabled = false;
    } catch (err) {
      status.textContent = "Servers didn't load. Try again in a moment.";
      status.hidden = false;
      more.disabled = false;
      console.warn('[launcher] servers failed:', err.message);
    }
  };
  more.addEventListener('click', load);
  load();
  return box;
}

function eventsTab(events) {
  const box = el('div', 'tab-body');
  const list = el('div', 'list-rows');
  for (const event of events) {
    const row = el('div', 'list-row plain');
    const text = el('span', 'list-text');
    text.append(el('strong', '', event.displayTitle || event.title), el('span', '', `${longDate(event.eventTime.startUtc)} to ${longDate(event.eventTime.endUtc)}`));
    if (event.displaySubtitle) text.append(el('span', '', event.displaySubtitle));
    row.append(text);
    list.append(row);
  }
  box.append(list);
  return box;
}

function gallery(art, media, name) {
  const wrap = el('div', 'gallery');
  const main = el('div', 'gallery-main');
  const picture = image(art, name);
  main.append(picture);
  wrap.append(main);
  if (media.length > 1) {
    const strip = el('div', 'gallery-strip');
    const items = media.map((url, index) => {
      const thumb = button('gallery-thumb');
      thumb.setAttribute('aria-label', `Show image ${index + 1} of ${media.length}`);
      thumb.setAttribute('aria-pressed', String(index === 0));
      thumb.append(image(url));
      thumb.addEventListener('click', () => {
        picture.src = url;
        items.forEach((item, i) => item.setAttribute('aria-pressed', String(i === index)));
      });
      return thumb;
    });
    strip.append(...items);
    wrap.append(strip);
  }
  return wrap;
}

function votes(universeId, totals, mine) {
  const row = el('div', 'votes');
  let current = mine?.userVote ?? null;
  let up = totals?.upVotes || 0;
  let down = totals?.downVotes || 0;
  const can = mine?.canVote === true;
  const upButton = button('action');
  const downButton = button('action');
  const paint = () => {
    const total = up + down;
    upButton.replaceChildren(icon('thumb-up', current === true), total ? `${Math.round((up / total) * 100)}%` : 'Upvote');
    downButton.replaceChildren(icon('thumb-down', current === false));
    upButton.setAttribute('aria-label', current === true ? 'Remove your upvote' : 'Upvote this game');
    downButton.setAttribute('aria-label', current === false ? 'Remove your downvote' : 'Downvote this game');
    upButton.setAttribute('aria-pressed', String(current === true));
    downButton.setAttribute('aria-pressed', String(current === false));
  };
  const vote = async choice => {
    const next = current === choice ? null : choice;
    const before = { current, up, down };
    if (current === true) up--;
    if (current === false) down--;
    if (next === true) up++;
    if (next === false) down++;
    current = next;
    paint();
    try {
      await send(`https://games.roblox.com/v1/games/${universeId}/user-votes`, 'PATCH', { vote: next });
    } catch (err) {
      ({ current, up, down } = before);
      paint();
      failed("Your vote didn't save.", err);
    }
  };
  upButton.disabled = !can;
  downButton.disabled = !can;
  if (!can) {
    upButton.title = 'Play this game before voting';
    downButton.title = 'Play this game before voting';
  }
  upButton.addEventListener('click', () => vote(true));
  downButton.addEventListener('click', () => vote(false));
  paint();
  row.append(upButton, downButton);
  return row;
}

function toggle(label, activeLabel, name, active, run) {
  const node = button('action');
  let on = active;
  const paint = () => {
    node.replaceChildren(icon(name, on), on ? activeLabel : label);
    node.setAttribute('aria-pressed', String(on));
  };
  node.addEventListener('click', async () => {
    on = !on;
    paint();
    try {
      await run(on);
    } catch (err) {
      on = !on;
      paint();
      failed("That didn't save.", err);
    }
  });
  paint();
  return node;
}

function inviteDialog(info) {
  const dialog = el('dialog', 'dialog');
  dialog.append(el('h2', '', 'Invite a friend'), el('p', '', `Sends a link to ${info.name} in chat.`));
  const list = el('div', 'dialog-list');
  const people = state.friends.slice(0, 40);
  if (!people.length) list.append(el('p', 'section-note', 'None of your friends are online right now.'));
  for (const friend of people) {
    const row = button('dialog-row');
    row.append(image(state.faces[friend.id]), el('span', '', state.names[friend.id]?.displayName || 'Friend'));
    row.addEventListener('click', async () => {
      row.disabled = true;
      try {
        await sendToUser(friend.id, robloxUrl(`/games/${info.rootPlaceId}`));
        toast('Invite sent');
        dialog.close();
        dialog.remove();
      } catch (err) {
        row.disabled = false;
        failed("The invite didn't send.", err);
      }
    });
    list.append(row);
  }
  const cancel = button('more', 'Cancel');
  cancel.addEventListener('click', () => {
    dialog.close();
    dialog.remove();
  });
  const actions = el('div', 'dialog-actions');
  actions.append(cancel);
  dialog.append(list, actions);
  document.body.append(dialog);
  dialog.showModal();
}

function moreActions(info) {
  const wrap = el('div', 'game-links');
  const share = button('text-action');
  share.append(icon('chain-link'), 'Copy link');
  share.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(robloxUrl(`/games/${info.rootPlaceId}`));
      toast('Link copied');
    } catch {
      toast("Couldn't copy the link.", true);
    }
  });
  const invite = button('text-action');
  invite.append(icon('person-plus'), 'Invite');
  invite.addEventListener('click', () => inviteDialog(info));
  const report = link('text-action', robloxUrl(`/abusereport/asset?id=${info.rootPlaceId}`));
  report.target = '_blank';
  report.rel = 'noopener';
  report.append(icon('flag'), 'Report');
  const hide = button('text-action');
  const isHidden = () => hiddenGames().has(String(info.id));
  const paint = () => hide.replaceChildren(icon('eye-slash'), isHidden() ? 'Show on Home again' : 'Not interested');
  hide.addEventListener('click', () => {
    setGameHidden(info.id, !isHidden());
    paint();
    toast(isHidden() ? 'Hidden from your Home page' : 'Back on your Home page');
  });
  paint();
  wrap.append(share, invite, report, hide);
  return wrap;
}

function render(root, game, loaded, related) {
  if (loaded && document.documentElement.dataset.theme === 'xbox') {
    renderXboxGame(root, game, loaded, related, { storeTab, serversTab, eventsTab, inviteDialog });
    return;
  }
  const page = el('div', 'game-page');
  const back = button('back');
  back.append(icon('chevron-large-left'), 'Back');
  back.addEventListener('click', () => {
    if (history.length > 1) history.back();
    else location.hash = '#/';
  });
  const top = el('div', 'game-top');
  const side = el('div', 'game-side');
  side.append(el('h1', '', loaded?.info.name || game?.name || 'Loading…'));
  const creator = loaded?.info.creator;
  if (creator?.name) {
    const by = el('p', 'by');
    const anchor = link('', creator.type === 'Group' ? `#/group/${creator.id}` : `#/user/${creator.id}`, `By ${creator.name}`);
    by.append(anchor);
    if (creator.hasVerifiedBadge) {
      const badge = icon('verified-mono', true);
      badge.setAttribute('aria-label', 'Verified creator');
      by.append(badge);
    }
    side.append(by);
  }
  const placeId = loaded?.info.rootPlaceId || game?.rootPlaceId;
  const start = button('play big');
  start.append(icon('play-large', true), 'Play');
  start.disabled = !placeId;
  start.addEventListener('click', () => play(placeId));
  side.append(start);
  const friend = loaded?.friend;
  if (friend?.serverId) {
    const name = state.names[friend.id]?.displayName || 'friend';
    const join = button('more big', `Join ${name}`);
    join.addEventListener('click', () => joinServer(friend.placeId || friend.rootPlaceId, friend.serverId));
    side.append(join);
  }
  if (loaded?.status?.isPlayable === false) {
    console.warn('[launcher] not playable:', loaded.status.playabilityStatus);
    start.disabled = true;
    start.replaceChildren("Can't play");
    side.append(el('p', 'reason', loaded.status.unplayableDisplayText || "This game isn't available to your account right now."));
  }
  if (loaded) {
    const actions = el('div', 'game-actions');
    const universe = loaded.info.id;
    actions.append(
      toggle('Favorite', 'Favorited', 'star', Boolean(loaded.info.isFavoritedByUser), on => api(`https://games.roblox.com/v1/games/${universe}/favorites`, { isFavorited: on })),
      votes(universe, loaded.votes, loaded.userVote),
    );
    if (loaded.follow && (loaded.follow.CanFollow || loaded.follow.IsFollowing)) {
      actions.append(toggle('Follow', 'Following', 'bell', Boolean(loaded.follow.IsFollowing), on => send(`https://followings.roblox.com/v1/users/${state.me.id}/universes/${universe}`, on ? 'POST' : 'DELETE')));
    }
    side.append(actions, moreActions(loaded.info));
  }
  top.append(gallery(state.art[game?.universeId] || loaded?.media[0], loaded?.media || [], game?.name || ''), side);
  page.append(back, top);
  if (loaded) {
    const entries = [
      ['About', () => aboutTab(loaded.info, loaded.guide, loaded.voice)],
      ['Store', () => storeTab(loaded.info.id)],
      ['Servers', () => serversTab(loaded.info.rootPlaceId, 'public')],
      ['Private servers', () => serversTab(loaded.info.rootPlaceId, 'private')],
    ];
    if (loaded.events?.length) entries.push(['Events', () => eventsTab(loaded.events)]);
    page.append(tabs(entries));
  }
  if (related?.length) page.append(rowSection('You might also like', '', related.map(card)));
  root.replaceChildren(page);
}

function imageReady(src) {
  if (!src) return Promise.resolve();
  const preload = new Image();
  preload.src = src;
  return Promise.race([preload.decode().catch(() => {}), new Promise(done => setTimeout(done, IMAGE_WAIT_MS))]);
}

export async function showGame(root, { id, friend }, alive) {
  skeleton(root);
  try {
    const [details, playability, voteTotals, userVote, media, recommended, guide, voice, follow, events] = await Promise.all([
      api(`https://games.roblox.com/v1/games?universeIds=${id}`),
      api(`https://games.roblox.com/v1/games/multiget-playability-status?universeIds=${id}`).catch(() => []),
      api(`https://games.roblox.com/v1/games/votes?universeIds=${id}`).catch(() => ({})),
      api(`https://games.roblox.com/v1/games/${id}/votes/user`).catch(() => null),
      api(`https://games.roblox.com/v2/games/${id}/media`).catch(() => ({})),
      api(`https://games.roblox.com/v1/games/recommendations/game/${id}?maxRows=12`).catch(() => ({})),
      api('https://apis.roblox.com/experience-guidelines-api/experience-guidelines/get-age-recommendation', { universeId: String(id) }).catch(() => null),
      api(`https://voice.roblox.com/v1/settings/universe/${id}`).catch(() => null),
      state.me ? api(`https://followings.roblox.com/v1/users/${state.me.id}/universes/${id}/status`).catch(() => null) : null,
      api(`https://apis.roblox.com/virtual-events/v1/universes/${id}/virtual-events?limit=5`).catch(() => ({})),
    ]);
    if (!alive()) return;
    const info = details.data?.[0];
    if (!info) {
      root.replaceChildren(el('p', 'section-note', 'Roblox has no game with that ID.'));
      return;
    }
    rememberGame({ universeId: info.id, rootPlaceId: info.rootPlaceId, name: info.name, playerCount: info.playing });
    const imageIds = (media.data || []).filter(m => m.imageId && m.approved).slice(0, 8);
    const images = await thumbnails(imageIds.map(m => ({ key: String(m.imageId), request: { targetId: m.imageId, type: 'Asset', size: '768x432' } }))).catch(() => ({}));
    const related = (recommended.games || []).map(g => ({ universeId: g.universeId, rootPlaceId: g.placeId, name: g.name, playerCount: g.playerCount, totalUpVotes: g.totalUpVotes, totalDownVotes: g.totalDownVotes }));
    await gameArt(related.concat(state.games[info.id] || []));
    const friendRow = friend ? state.friends.find(f => String(f.id) === friend) : null;
    if (friendRow) await Promise.all([faces([friendRow.id]), userNames([friendRow.id])]);
    await imageReady(state.art[info.id] || images[imageIds[0]?.imageId]);
    if (!alive()) return;
    render(root, state.games[info.id], {
      info,
      media: imageIds.map(m => images[m.imageId]).filter(Boolean),
      votes: voteTotals.data?.[0],
      userVote,
      status: Array.isArray(playability) ? playability[0] : null,
      friend: friendRow,
      guide,
      voice,
      follow,
      events: (events.data || []).filter(e => e.eventStatus !== 'unpublished'),
    }, related);
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showGame(root, { id, friend }, alive));
  }
}
