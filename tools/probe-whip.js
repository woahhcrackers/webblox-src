// Local probe for the WHIP→relay path: speaks the engine's data-channel protocol to whip.js and
// checks that the chosen relay can patch the UDMUX routing header for the target it is dialling.
const { RTCPeerConnection } = require('werift');

(async () => {
  const relay = process.argv[2] || ''; // '' = no hint, so whip runs its fallback
  const target = process.argv[3] || '127.0.0.1:9';
  const pc = new RTCPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel(`proxy to ${target}`);
  dc.onopen = () => {
    console.log('data channel open');
    dc.send('hello from browser');
    dc.send(`forward ${target}`);
    // A raw RakNet datagram: the relay must prepend the UDMUX routing header for this target.
    setTimeout(() => {
      try { dc.send(Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08])); } catch (e) { console.log('send failed:', e.message); }
    }, 700);
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise(r => {
    if (pc.iceGatheringState === 'complete') return r();
    const t = setTimeout(r, 3000);
    pc.iceGatheringStateChange.subscribe(s => { if (s === 'complete') { clearTimeout(t); r(); } });
  });

  const query = relay ? `?relay=${relay}` : '';
  const res = await fetch(`http://127.0.0.1:4308/whip${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sdp: pc.localDescription.sdp })
  });
  console.log(`whip POST /whip${query} ->`, res.status);
  if (res.status !== 201) { console.log(await res.text()); process.exit(1); }
  const answer = await res.json();
  await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
  console.log('answer applied');

  await new Promise(r => setTimeout(r, 6000));
  console.log('done');
  process.exit(0);
})().catch(e => { console.error('probe failed:', e.message); process.exit(1); });
