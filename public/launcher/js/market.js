import { api, button, compact, confirmDialog, el, failed, icon, image, link, loadFailure, loadMore, longDate, pageHead, robloxUrl, rowSection, section, send, skeleton, state, thumbnails, toast } from './core.js';
import { previewStage } from './stage.js';

const ROBUX_CURRENCY = 1;

const CART_KEY = 'webblox.launcher.cart';
const SALES = 'https://apis.roblox.com/marketplace-sales/v1/item';
const COLLECTIBLE_RESTRICTIONS = new Set(['Limited', 'LimitedUnique', 'Collectible']);
const BUNDLE_TYPES = { BodyParts: 'Character', AvatarAnimations: 'Animations', Shoes: 'Shoes', DynamicHead: 'Head' };
const cartListeners = new Set();

const loadCart = () => {
  try {
    return JSON.parse(localStorage.getItem(CART_KEY)) || [];
  } catch {
    return [];
  }
};

function saveCart(items) {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
  } catch {}
  cartListeners.forEach(listener => listener());
}

const inCart = item => loadCart().some(entry => entry.id === item.id && entry.itemType === item.itemType);

const robuxAmount = (value, className = 'robux-amount') => {
  const node = el('span', className);
  node.setAttribute('aria-label', `${value.toLocaleString('en')} Robux`);
  node.append(icon('robux'), value.toLocaleString('en'));
  return node;
};

const itemPrice = item => item.lowestPrice ?? item.price ?? 0;

async function firstSalePurchase(item) {
  const me = String(state.me.id);
  if (item.collectibleItemId) {
    const [market] = await api('https://apis.roblox.com/marketplace-items/v1/items/details', { itemIds: [item.collectibleItemId] });
    if (!market?.collectibleProductId) throw new Error('Roblox did not return this item for sale.');
    const result = await api(`${SALES}/${item.collectibleItemId}/purchase-item`, {
      collectibleItemId: item.collectibleItemId,
      collectibleProductId: market.collectibleProductId,
      expectedCurrency: ROBUX_CURRENCY,
      expectedPrice: market.price ?? item.price ?? 0,
      expectedPurchaserId: me,
      expectedPurchaserType: 'User',
      expectedSellerId: item.expectedSellerId ?? item.creatorTargetId,
      expectedSellerType: item.creatorType,
      idempotencyKey: crypto.randomUUID(),
    });
    if (result.purchased === false) throw new Error(result.errorMessage || result.purchaseResult || 'Roblox declined the purchase.');
    return;
  }
  const details = await api(`https://economy.roblox.com/v2/assets/${item.id}/details`);
  const result = await api(`https://economy.roblox.com/v1/purchases/products/${details.ProductId}`, { expectedCurrency: ROBUX_CURRENCY, expectedPrice: item.price ?? 0, expectedSellerId: item.creatorTargetId });
  if (result.purchased === false) throw new Error(result.errorMsg || result.reason || 'Roblox declined the purchase.');
}

async function resalePurchase(item, listing) {
  const result = await api(`${SALES}/${item.collectibleItemId}/purchase-resale`, {
    collectibleItemId: item.collectibleItemId,
    collectibleItemInstanceId: listing.collectibleItemInstanceId,
    collectibleProductId: listing.collectibleProductId,
    expectedCurrency: ROBUX_CURRENCY,
    expectedPrice: listing.price,
    expectedPurchaserId: String(state.me.id),
    expectedPurchaserType: 'User',
    expectedSellerId: listing.seller.sellerId,
    expectedSellerType: listing.seller.sellerType,
    idempotencyKey: crypto.randomUUID(),
  });
  if (result.purchased === false) throw new Error(result.errorMessage || result.purchaseResult || 'Roblox declined the purchase.');
}

function cartButton() {
  const node = button('icon-button cart-button');
  const paint = () => {
    const count = loadCart().length;
    node.setAttribute('aria-label', count ? `Cart, ${count} ${count === 1 ? 'item' : 'items'}` : 'Cart');
    node.replaceChildren(icon('shopping-cart'));
    if (count) node.append(el('span', 'badge', String(count)));
  };
  cartListeners.add(() => {
    if (node.isConnected) paint();
  });
  node.addEventListener('click', openCart);
  paint();
  return node;
}

async function openCart() {
  const dialog = el('dialog', 'dialog cart-dialog');
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  const list = el('div', 'dialog-list cart-list');
  const footer = el('div', 'dialog-actions');
  const paint = async () => {
    const entries = loadCart();
    if (!entries.length) {
      list.replaceChildren(el('p', 'section-note', 'Your cart is empty.'));
      const done = button('more', 'Close');
      done.addEventListener('click', close);
      footer.replaceChildren(done);
      return;
    }
    const art = await itemThumbs(entries).catch(() => ({}));
    list.replaceChildren(...entries.map(entry => {
      const row = el('div', 'cart-row');
      const open = link('cart-open', `#/item/${entry.itemType}/${entry.id}`);
      open.addEventListener('click', close);
      const text = el('span', 'list-text');
      text.append(el('strong', '', entry.name), robuxAmount(entry.price));
      open.append(image(art[`${entry.itemType}:${entry.id}`], '', true), text);
      const remove = button('icon-button');
      remove.setAttribute('aria-label', `Remove ${entry.name} from cart`);
      remove.append(icon('x'));
      remove.addEventListener('click', () => {
        saveCart(loadCart().filter(other => !(other.id === entry.id && other.itemType === entry.itemType)));
        paint();
      });
      row.append(open, remove);
      return row;
    }));
    const total = entries.reduce((sum, entry) => sum + entry.price, 0);
    const keep = button('more', 'Keep shopping');
    keep.addEventListener('click', close);
    const buy = button('play', `Buy all for ${total.toLocaleString('en')} Robux`);
    buy.addEventListener('click', async () => {
      const yes = await confirmDialog(`Buy ${entries.length} ${entries.length === 1 ? 'item' : 'items'}?`, `This spends ${total.toLocaleString('en')} Robux. You have ${(state.robux ?? 0).toLocaleString('en')}.`, `Spend ${total.toLocaleString('en')} Robux`);
      if (!yes) return;
      buy.disabled = true;
      let bought = 0;
      for (const entry of entries) {
        try {
          const details = await api(`https://catalog.roblox.com/v1/catalog/items/${entry.id}/details?itemType=${entry.itemType}`);
          if (itemPrice(details) !== entry.price) throw new Error('The price changed.');
          await firstSalePurchase(details);
          saveCart(loadCart().filter(other => !(other.id === entry.id && other.itemType === entry.itemType)));
          bought++;
        } catch (err) {
          failed(`${entry.name} wasn't bought.`, err);
        }
      }
      if (bought) toast(`Bought ${bought} ${bought === 1 ? 'item' : 'items'}`);
      buy.disabled = false;
      paint();
    });
    footer.replaceChildren(keep, buy);
  };
  dialog.append(el('h2', '', 'Cart'), list, footer);
  document.body.append(dialog);
  dialog.showModal();
  paint();
}

function priceChart(points) {
  const data = points.map(point => ({ value: point.value, date: new Date(point.date) })).sort((a, b) => a.date - b.date);
  const values = data.map(point => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const start = data[0].date.getTime();
  const span = Math.max(1, data[data.length - 1].date.getTime() - start);
  const x = point => ((point.date.getTime() - start) / span) * 100;
  const y = point => 96 - ((point.value - min) / Math.max(1, max - min)) * 92;
  const wrap = el('div', 'price-chart');
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', `Resale price from ${longDate(data[0].date)} to ${longDate(data[data.length - 1].date)}, between ${min.toLocaleString('en')} and ${max.toLocaleString('en')} Robux.`);
  const plot = el('div', 'price-plot');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', data.map(point => `${x(point).toFixed(2)},${y(point).toFixed(2)}`).join(' '));
  line.setAttribute('fill', 'none');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  const cross = el('span', 'price-cross');
  const dot = el('span', 'price-dot');
  const tip = el('span', 'price-tip');
  cross.hidden = true;
  dot.hidden = true;
  tip.hidden = true;
  plot.append(svg, cross, dot, tip);
  plot.addEventListener('pointermove', event => {
    const box = plot.getBoundingClientRect();
    const at = ((event.clientX - box.left) / box.width) * 100;
    const point = data.reduce((best, item) => (Math.abs(x(item) - at) < Math.abs(x(best) - at) ? item : best), data[0]);
    const left = x(point);
    cross.hidden = false;
    dot.hidden = false;
    tip.hidden = false;
    cross.style.left = `${left}%`;
    dot.style.left = `${left}%`;
    dot.style.top = `${y(point)}%`;
    tip.textContent = `${point.value.toLocaleString('en')} Robux, ${longDate(point.date)}`;
    tip.style.left = `${Math.min(70, Math.max(0, left))}%`;
  });
  plot.addEventListener('pointerleave', () => {
    cross.hidden = true;
    dot.hidden = true;
    tip.hidden = true;
  });
  const scale = el('div', 'price-scale');
  scale.append(el('span', '', longDate(data[0].date)), el('span', '', `Low ${compact(min)}, high ${compact(max)}`), el('span', '', longDate(data[data.length - 1].date)));
  wrap.append(plot, scale);
  return wrap;
}

function resaleSection(item, resale, listings, onBought) {
  const body = el('div', 'resale');
  const facts = el('dl', 'facts');
  for (const [label, value] of [['Lowest price', item.lowestResalePrice], ['Average sale', resale?.recentAveragePrice], ['Original price', resale?.originalPrice], ['Total sales', resale?.sales]]) {
    if (value === undefined || value === null) continue;
    const row = el('div');
    row.append(el('dt', '', label), el('dd', '', value.toLocaleString('en')));
    facts.append(row);
  }
  body.append(facts);
  if (resale?.priceDataPoints?.length > 1) body.append(priceChart(resale.priceDataPoints));
  if (listings.length) {
    const rows = el('div', 'list-rows');
    for (const listing of listings) {
      const row = el('div', 'list-row plain');
      const text = el('span', 'list-text');
      text.append(el('strong', '', listing.seller?.name || 'Seller'), el('span', '', listing.serialNumber ? `Serial #${listing.serialNumber}` : 'Reseller'));
      const buy = button('join');
      buy.append(`Buy for ${listing.price.toLocaleString('en')}`);
      buy.addEventListener('click', async () => {
        const yes = await confirmDialog(`Buy ${item.name}?`, `This spends ${listing.price.toLocaleString('en')} Robux, paid to ${listing.seller?.name || 'the seller'}. You have ${(state.robux ?? 0).toLocaleString('en')}.`, `Spend ${listing.price.toLocaleString('en')} Robux`);
        if (!yes) return;
        buy.disabled = true;
        try {
          await resalePurchase(item, listing);
          toast(`${item.name} is yours`);
          onBought();
        } catch (err) {
          buy.disabled = false;
          failed('The purchase failed.', err);
        }
      });
      row.append(text, buy);
      rows.append(row);
    }
    body.append(rows);
  }
  return section('Resale', '', body);
}

async function relatedItems(rows) {
  if (!rows.length) return [];
  const details = await itemDetails(rows);
  const art = await itemThumbs(details).catch(() => ({}));
  return details.map(item => marketTile(item, art));
}

function tryOnRender(item, avatar, details, kind) {
  const worn = avatar.assets.map(asset => ({ id: asset.id, assetTypeId: asset.assetType?.id, meta: asset.meta }));
  const adding = item.itemType === 'Bundle'
    ? (item.bundledItems || []).filter(part => part.type === 'Asset').map(part => ({ id: part.id, assetTypeId: part.assetType }))
    : [{ id: item.id, assetTypeId: item.assetType }];
  const replacing = new Set(adding.map(part => part.assetTypeId));
  const limits = new Map((details.wearableAssetTypes || []).map(type => [type.id, type.maxNumber]));
  const kept = worn.filter(asset => !replacing.has(asset.assetTypeId) || (limits.get(asset.assetTypeId) || 1) > 1);
  const assets = kept.concat(adding).map(asset => (asset.meta ? { id: asset.id, meta: asset.meta } : { id: asset.id }));
  const colors = avatar.bodyColor3s;
  return api('https://avatar.roblox.com/v1/avatar/render', {
    thumbnailConfig: { thumbnailId: item.id, thumbnailType: kind, size: '420x420' },
    avatarDefinition: {
      assets,
      bodyColors: { headColor: colors.headColor3, leftArmColor: colors.leftArmColor3, leftLegColor: colors.leftLegColor3, rightArmColor: colors.rightArmColor3, rightLegColor: colors.rightLegColor3, torsoColor: colors.torsoColor3 },
      scales: avatar.scales,
      playerAvatarType: { playerAvatarType: avatar.playerAvatarType },
    },
  });
}

export async function showItem(root, { type, id }, alive) {
  skeleton(root);
  const itemType = type === 'Bundle' ? 'Bundle' : 'Asset';
  const favoritePath = itemType === 'Bundle' ? 'bundles' : 'assets';
  try {
    const me = state.me || await api('https://users.roblox.com/v1/users/authenticated');
    state.me = state.me || { id: me.id, name: me.displayName || me.name };
    const [item, owned, favorite, economy, rules, wearing, large] = await Promise.all([
      api(`https://catalog.roblox.com/v1/catalog/items/${id}/details?itemType=${itemType}`),
      api(`https://inventory.roblox.com/v1/users/${state.me.id}/items/${itemType}/${id}/is-owned`).catch(() => false),
      api(`https://catalog.roblox.com/v1/favorites/users/${state.me.id}/${favoritePath}/${id}/favorite`).catch(() => null),
      itemType === 'Asset' ? api(`https://economy.roblox.com/v2/assets/${id}/details`).catch(() => null) : null,
      api('https://avatar.roblox.com/v1/avatar-rules').catch(() => ({})),
      api(`https://avatar.roblox.com/v1/users/${state.me.id}/currently-wearing`).catch(() => ({})),
      thumbnails([{ key: 'large', request: { targetId: Number(id), type: itemType === 'Bundle' ? 'BundleThumbnail' : 'Asset', size: '420x420' } }]).catch(() => ({})),
    ]);
    if (!alive()) return;

    const restricted = (item.itemRestrictions || []).some(tag => COLLECTIBLE_RESTRICTIONS.has(tag));
    const outfit = (item.bundledItems || []).find(part => part.type === 'UserOutfit');
    const url3d = itemType === 'Bundle'
      ? outfit && `https://thumbnails.roblox.com/v1/users/outfit-3d?outfitId=${outfit.id}`
      : `https://thumbnails.roblox.com/v1/assets-thumbnail-3d?assetId=${id}`;
    const base3d = url3d ? (previous, viewer) => viewer.thumbnail3d(url3d, previous) : null;
    const base2d = async () => large.large;
    const tryOn = button('avatar-try', 'Try on');
    tryOn.setAttribute('aria-pressed', 'false');
    const stage = previewStage({ src: large.large, alt: item.name, source3d: base3d, source2d: base2d, quiet: true, extras: [tryOn] });
    let avatarData = null;
    tryOn.addEventListener('click', async () => {
      const on = tryOn.getAttribute('aria-pressed') !== 'true';
      tryOn.setAttribute('aria-pressed', String(on));
      tryOn.textContent = on ? 'Stop trying on' : 'Try on';
      if (!on) {
        await stage.swap(base3d, base2d);
        return;
      }
      try {
        avatarData = avatarData || await api('https://avatar.roblox.com/v2/avatar/avatar');
        const render3d = async (previous, viewer) => {
          const result = await tryOnRender(item, avatarData, rules, '3d');
          if (result.state !== 'Completed' || !result.imageUrl || result.imageUrl === previous) return null;
          return { url: result.imageUrl, data: await api(result.imageUrl) };
        };
        const render2d = async () => {
          const result = await tryOnRender(item, avatarData, rules, '2dWebp');
          return result.state === 'Completed' ? result.imageUrl : null;
        };
        const done = await stage.swap(render3d, render2d);
        if (!done && tryOn.getAttribute('aria-pressed') === 'true') {
          toast("Roblox couldn't render this on your avatar.", true);
          tryOn.setAttribute('aria-pressed', 'false');
          tryOn.textContent = 'Try on';
          await stage.swap(base3d, base2d);
        }
      } catch (err) {
        failed("Try on didn't work.", err);
        tryOn.setAttribute('aria-pressed', 'false');
        tryOn.textContent = 'Try on';
        await stage.swap(base3d, base2d);
      }
    });

    const social = el('div', 'item-social');
    let favorited = Boolean(favorite);
    let favoriteCount = item.favoriteCount ?? 0;
    const fav = button('text-action');
    const paintFav = () => {
      fav.replaceChildren(icon('star', favorited), compact(favoriteCount));
      fav.setAttribute('aria-pressed', String(favorited));
      fav.setAttribute('aria-label', `${favorited ? 'Remove from favorites' : 'Add to favorites'}, ${compact(favoriteCount)} favorites`);
    };
    fav.addEventListener('click', async () => {
      const url = `https://catalog.roblox.com/v1/favorites/users/${state.me.id}/${favoritePath}/${id}/favorite`;
      try {
        if (favorited) await send(url, 'DELETE');
        else await api(url, {});
        favoriteCount += favorited ? -1 : 1;
        favorited = !favorited;
        paintFav();
      } catch (err) {
        failed("That didn't save.", err);
      }
    });
    paintFav();
    const share = button('text-action');
    share.append(icon('chain-link'), 'Copy link');
    share.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(robloxUrl(`/${itemType === 'Bundle' ? 'bundles' : 'catalog'}/${id}`));
        toast('Link copied');
      } catch {
        toast("Couldn't copy the link.", true);
      }
    });
    const outside = link('text-action', robloxUrl(`/${itemType === 'Bundle' ? 'bundles' : 'catalog'}/${id}`));
    outside.target = '_blank';
    outside.rel = 'noopener';
    outside.append(icon('arrow-up-right-from-square'), 'Open on Roblox');
    const report = link('text-action', robloxUrl(`/abusereport/asset?id=${id}`));
    report.target = '_blank';
    report.rel = 'noopener';
    report.append(icon('flag'), 'Report');
    social.append(fav, share, outside, report);
    const media = el('div', 'item-media');
    media.append(stage.node, social);

    const info = el('div', 'item-info');
    const titleRow = el('div', 'item-title');
    titleRow.append(el('h1', '', item.name), cartButton());
    const by = el('p', 'by');
    by.append(link('', item.creatorType === 'Group' ? `#/group/${item.creatorTargetId}` : `#/user/${item.creatorTargetId}`, `By ${item.creatorName}`));
    if (item.creatorHasVerifiedBadge) {
      const badge = icon('verified-mono', true);
      badge.setAttribute('aria-label', 'Verified creator');
      by.append(badge);
    }
    info.append(titleRow, by);
    const tags = el('div', 'item-tags');
    for (const tag of item.itemRestrictions || []) {
      const label = { Limited: 'Limited', LimitedUnique: 'Limited U', Collectible: 'Limited', Rthro: 'Rthro', Live: 'Live' }[tag];
      if (label) tags.append(el('span', 'item-tag', label));
    }
    if (owned === true) tags.append(el('span', 'item-tag owned', 'You own this'));
    if (tags.children.length) info.append(tags);

    const onSale = item.isPurchasable !== false && !item.isOffSale && item.priceStatus !== 'Off Sale' && (item.price !== undefined || item.priceStatus === 'Free');
    const hasResale = Boolean(item.hasResellers && item.lowestResalePrice);
    const listings = hasResale && item.collectibleItemId ? (await api(`${SALES}/${item.collectibleItemId}/resellers?limit=30`).catch(() => ({}))).data || [] : [];
    const priceRow = el('div', 'item-price');
    if (onSale) {
      if (itemPrice(item)) priceRow.append(robuxAmount(itemPrice(item)));
      else priceRow.append('Free');
    } else if (hasResale) {
      priceRow.append(robuxAmount(item.lowestResalePrice), el('small', '', 'Lowest resale'));
    } else {
      priceRow.append('Off sale');
    }
    info.append(priceRow);

    const actions = el('div', 'item-actions');
    const reload = () => showItem(root, { type, id }, alive);
    if (owned === true && itemType === 'Asset') {
      let worn = (wearing.assetIds || []).includes(Number(id));
      const wear = button('play');
      const paintWear = () => {
        wear.textContent = worn ? 'Take off' : 'Wear';
      };
      wear.addEventListener('click', async () => {
        wear.disabled = true;
        try {
          await api(`https://avatar.roblox.com/v1/avatar/assets/${id}/${worn ? 'remove' : 'wear'}`, {});
          worn = !worn;
          paintWear();
        } catch (err) {
          failed("That didn't save.", err);
        }
        wear.disabled = false;
      });
      paintWear();
      actions.append(wear, link('more', '#/avatar', 'Open Avatar'));
      if (!itemPrice(item) && !restricted) {
        const drop = button('text-action', 'Remove from inventory');
        drop.addEventListener('click', async () => {
          if (!await confirmDialog(`Remove ${item.name}?`, 'This takes the free item out of your inventory.', 'Remove', true)) return;
          try {
            await send(`https://inventory.roblox.com/v2/inventory/asset/${id}`, 'DELETE');
            toast('Removed from your inventory');
            reload();
          } catch (err) {
            failed("That didn't work.", err);
          }
        });
        actions.append(drop);
      }
    } else if (owned === true) {
      actions.append(link('play', '#/avatar', 'Open Avatar'));
    } else if (onSale) {
      const price = itemPrice(item);
      const buy = button('play', price ? 'Buy' : 'Get');
      buy.addEventListener('click', async () => {
        const yes = await confirmDialog(`Buy ${item.name}?`, price ? `This spends ${price.toLocaleString('en')} Robux. You have ${(state.robux ?? 0).toLocaleString('en')}.` : 'This item is free.', price ? `Spend ${price.toLocaleString('en')} Robux` : 'Get item');
        if (!yes) return;
        buy.disabled = true;
        try {
          await firstSalePurchase(item);
          toast(`${item.name} is yours`);
          reload();
        } catch (err) {
          buy.disabled = false;
          failed('The purchase failed.', err);
        }
      });
      const toCart = button('more');
      const paintCart = () => {
        toCart.textContent = inCart(item) ? 'Remove from cart' : 'Add to cart';
      };
      toCart.addEventListener('click', () => {
        saveCart(inCart(item) ? loadCart().filter(entry => !(entry.id === item.id && entry.itemType === item.itemType)) : loadCart().concat({ id: item.id, itemType: item.itemType, name: item.name, price }));
        paintCart();
      });
      cartListeners.add(() => {
        if (toCart.isConnected) paintCart();
      });
      paintCart();
      actions.append(buy);
      if (price) actions.append(toCart);
    } else if (listings.length) {
      const buy = button('play', 'Buy from lowest seller');
      buy.addEventListener('click', async () => {
        const listing = listings[0];
        const yes = await confirmDialog(`Buy ${item.name}?`, `This spends ${listing.price.toLocaleString('en')} Robux, paid to ${listing.seller?.name || 'the seller'}. You have ${(state.robux ?? 0).toLocaleString('en')}.`, `Spend ${listing.price.toLocaleString('en')} Robux`);
        if (!yes) return;
        buy.disabled = true;
        try {
          await resalePurchase(item, listing);
          toast(`${item.name} is yours`);
          reload();
        } catch (err) {
          buy.disabled = false;
          failed('The purchase failed.', err);
        }
      });
      actions.append(buy);
    }
    if (actions.children.length) info.append(actions);

    const typeName = itemType === 'Bundle'
      ? BUNDLE_TYPES[item.bundleType] || BUNDLE_TYPES[{ 1: 'BodyParts', 2: 'AvatarAnimations', 3: 'Shoes', 4: 'DynamicHead' }[item.bundleType]] || 'Bundle'
      : (rules.wearableAssetTypes || []).find(entry => entry.id === item.assetType)?.name || economy?.AssetTypeId && `Type ${economy.AssetTypeId}`;
    const placement = (item.taxonomy || []).map(entry => entry.taxonomyName).join(', ');
    const details = el('dl', 'item-details');
    for (const [label, value] of [
      ['Tradable', restricted ? 'Yes' : 'No'],
      ['Type', typeName],
      ['Placement', placement],
      ['Quantity', item.totalQuantity ? item.totalQuantity.toLocaleString('en') : null],
      ['Remaining', restricted && item.unitsAvailableForConsumption !== undefined && !item.isOffSale ? item.unitsAvailableForConsumption.toLocaleString('en') : null],
      ['Limit per person', item.quantityLimitPerUser || null],
      ['Sold in', item.saleLocationType && item.saleLocationType !== 'ShopOnly' && item.saleLocationType !== 'NotApplicable' ? friendlySaleLocation(item.saleLocationType) : null],
      ['Off sale on', item.offSaleDeadline ? longDate(item.offSaleDeadline) : null],
      ['Created', item.itemCreatedUtc ? longDate(item.itemCreatedUtc) : null],
      ['Updated', economy?.Updated ? longDate(economy.Updated) : null],
    ]) {
      if (value === null || value === undefined || value === '') continue;
      const row = el('div');
      row.append(el('dt', '', label), el('dd', '', String(value)));
      details.append(row);
    }
    if (item.description) {
      const row = el('div', 'item-description');
      row.append(el('dt', '', 'Description'), el('dd', 'description', item.description));
      details.append(row);
    }
    info.append(details);

    const page = el('div', 'item-page');
    const top = el('div', 'item-top');
    top.append(media, info);
    page.append(top);
    root.replaceChildren(page);
    stage.start();

    const extras = [];
    if (hasResale || (restricted && itemType === 'Asset')) {
      const resale = itemType === 'Asset' ? await api(`https://economy.roblox.com/v1/assets/${id}/resale-data`).catch(() => null) : null;
      if (resale || listings.length) extras.push(resaleSection(item, resale, listings, reload));
    }
    const parts = (item.bundledItems || []).filter(part => part.type === 'Asset');
    if (parts.length) {
      const tiles = await relatedItems(parts.map(part => ({ itemType: 'Asset', id: part.id })));
      if (tiles.length) extras.push(rowSection('Included items', '', tiles, null, 'row item-row'));
    }
    if (itemType === 'Asset') {
      const bundles = await api(`https://catalog.roblox.com/v1/assets/${id}/bundles?limit=10`).catch(() => ({}));
      const tiles = await relatedItems((bundles.data || []).map(bundle => ({ itemType: 'Bundle', id: bundle.id })));
      if (tiles.length) extras.push(rowSection('Part of these bundles', '', tiles, null, 'row item-row'));
    }
    const recommended = await api(itemType === 'Bundle'
      ? `https://catalog.roblox.com/v2/recommendations/bundles?bundleId=${id}&numItems=12`
      : `https://catalog.roblox.com/v2/recommendations/assets?assetId=${id}&assetTypeId=${item.assetType}&numItems=12`).catch(() => ({}));
    const tiles = await relatedItems((recommended.data || []).map(value => ({ itemType, id: value })));
    if (tiles.length) extras.push(rowSection('Recommended', '', tiles, null, 'row item-row'));
    if (alive()) page.append(...extras);
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showItem(root, { type, id }, alive));
  }
}

const friendlySaleLocation = value => ({ ExperiencesDevApiOnly: 'Experiences only', MyExperiencesOnly: "This creator's experiences", ShopAndMyExperiences: "Marketplace and this creator's experiences", ShopAndAllExperiences: 'Marketplace and experiences', DevApiOnly: 'Experiences only' }[value] || value.replace(/([a-z])([A-Z])/g, '$1 $2'));

const priceText = item => {
  if (item.priceStatus === 'Off Sale' || (item.price === undefined && item.lowestPrice === undefined && item.priceStatus !== 'Free')) return 'Off sale';
  const price = item.lowestPrice ?? item.price;
  return price ? `${compact(price)} Robux` : 'Free';
};

export async function itemDetails(list) {
  if (!list.length) return [];
  const { data = [] } = await api('https://catalog.roblox.com/v1/catalog/items/details', { items: list.map(i => ({ itemType: i.itemType, id: i.id })) });
  return data;
}

async function itemThumbs(items) {
  const request = item => ({ key: `${item.itemType}:${item.id}`, request: { targetId: item.id, type: item.itemType === 'Bundle' ? 'BundleThumbnail' : 'Asset', size: '150x150' } });
  return thumbnails(items.map(request)).catch(() => ({}));
}

function marketTile(item, thumbs) {
  const node = link('item-tile', `#/item/${item.itemType}/${item.id}`);
  const frame = el('span', 'item-image');
  frame.append(image(thumbs[`${item.itemType}:${item.id}`], '', true));
  const price = el('small');
  if (/Robux/.test(priceText(item))) price.append(robuxAmount(itemPrice(item)));
  else price.textContent = priceText(item);
  node.append(frame, el('span', 'item-name', item.name), price);
  return node;
}

export async function showMarket(root, params, alive) {
  skeleton(root);
  const filter = { category: 'All', sort: '0', keyword: '' };
  const grid = el('div', 'item-grid market');
  const status = el('p', 'section-note', '');
  const moreSlot = el('div');
  let token = 0;
  const load = async () => {
    const mine = ++token;
    grid.replaceChildren();
    moreSlot.replaceChildren();
    status.textContent = 'Loading…';
    let cursor = '';
    const page = async () => {
      const query = new URLSearchParams({ category: filter.category, limit: '30', sortType: filter.sort, includeNotForSale: 'false' });
      if (filter.keyword) query.set('keyword', filter.keyword);
      if (cursor) query.set('cursor', cursor);
      const result = await api(`https://catalog.roblox.com/v1/search/items?${query}`);
      const items = await itemDetails(result.data || []);
      const thumbs = await itemThumbs(items);
      if (mine !== token || !alive()) return false;
      grid.append(...items.map(item => marketTile(item, thumbs)));
      cursor = result.nextPageCursor || '';
      status.textContent = grid.children.length ? '' : 'Nothing matches that. Try another search.';
      return Boolean(cursor);
    };
    try {
      if (await page()) moreSlot.replaceChildren(loadMore('Show more', page));
    } catch (err) {
      status.textContent = "The Marketplace didn't load. Try again in a moment.";
      console.warn('[launcher] marketplace failed:', err.message);
    }
  };
  try {
    const categories = await api('https://catalog.roblox.com/v1/categories').catch(() => []);
    if (!alive()) return;
    const bar = el('form', 'filters');
    const search = el('input', 'filter-search');
    search.type = 'search';
    search.placeholder = 'Search the Marketplace';
    search.setAttribute('aria-label', 'Search the Marketplace');
    const select = (label, options, key) => {
      const wrap = el('label', 'filter');
      wrap.append(el('span', '', label));
      const node = el('select');
      for (const [value, text] of options) {
        const option = el('option', '', text);
        option.value = value;
        node.append(option);
      }
      node.addEventListener('change', () => {
        filter[key] = node.value;
        load();
      });
      wrap.append(node);
      return wrap;
    };
    const categoryOptions = [['All', 'All']].concat((Array.isArray(categories) ? categories : []).filter(c => c.isSearchable && c.category !== 'All').map(c => [c.category, c.name]));
    bar.append(search, select('Category', categoryOptions, 'category'), select('Sort', [['0', 'Relevance'], ['1', 'Most favorited'], ['2', 'Best selling'], ['3', 'Recently added'], ['4', 'Price: high to low'], ['5', 'Price: low to high']], 'sort'));
    bar.addEventListener('submit', event => {
      event.preventDefault();
      filter.keyword = search.value.trim();
      load();
    });
    const head = pageHead('Marketplace');
    head.classList.add('with-action');
    head.append(cartButton());
    root.replaceChildren(head, bar, grid, status, moreSlot);
    load();
  } catch (err) {
    if (alive()) loadFailure(root, err, () => showMarket(root, params, alive));
  }
}
