// reel-matcher.js
// Matches detected streams (popup cards) to the <video> elements on the page.
//
// Instagram/Facebook preload the next 2-3 reels while one is playing, so the
// popup lists several streams at once.  Each detected stream knows its exact
// duration (read from the MP4 header), and so does each <video> element on
// the page; matching the two tells which card is the reel on screen and which
// ones are the reels before/after it.

function durationTolerance(seconds) {
  return Math.max(0.35, seconds * 0.01);
}

// cards:    [{ key, durationSec }]
// pageInfo: { videos: [{ duration, top, left, thumbnail }], playingIndex }
// Returns Map<key, { state: "playing" | "next" | "previous" | "other", thumbnail }>
export function matchCardsToPageVideos(cards, pageInfo) {
  const result = new Map();
  const elements = (pageInfo && pageInfo.videos) || [];
  if (!elements.length) return result;

  // Every acceptable (card, element) pair, closest durations first; each card
  // and each element is used once.
  const pairs = [];
  cards.forEach((card) => {
    if (!card.durationSec) return;
    elements.forEach((el, index) => {
      const diff = Math.abs(card.durationSec - el.duration);
      if (diff <= durationTolerance(el.duration)) pairs.push({ card, index, diff });
    });
  });
  pairs.sort((a, b) => a.diff - b.diff);

  const usedCards = new Set();
  const usedElements = new Set();
  const playingIndex = typeof pageInfo.playingIndex === "number" ? pageInfo.playingIndex : -1;
  const playing = playingIndex >= 0 ? elements[playingIndex] : null;

  for (const { card, index } of pairs) {
    if (usedCards.has(card.key) || usedElements.has(index)) continue;
    usedCards.add(card.key);
    usedElements.add(index);

    const el = elements[index];
    let state = "other";
    if (index === playingIndex) {
      state = "playing";
    } else if (playing) {
      const after = el.top > playing.top + 1 || (Math.abs(el.top - playing.top) <= 1 && el.left > playing.left);
      state = after ? "next" : "previous";
    }
    result.set(card.key, { state, thumbnail: el.thumbnail || null });
  }
  return result;
}

const STATE_ORDER = { playing: 0, next: 1, other: 2, previous: 3 };

// Stable sort: the playing reel first, then upcoming, then the rest.
export function sortByPlayback(videos, matches, keyOf) {
  const rank = (v) => {
    const m = matches.get(keyOf(v));
    return m ? STATE_ORDER[m.state] : 2;
  };
  return videos
    .map((v, i) => ({ v, i }))
    .sort((a, b) => rank(a.v) - rank(b.v) || a.i - b.i)
    .map((x) => x.v);
}
