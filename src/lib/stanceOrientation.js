// Stance Max / Min: which way a spoke points once the user asks for every spoke
// to face outward (max) or inward (min). Topics do not all have five stances, so
// the middle and the flip come from the topic's own count, the same way
// RadarChartCore scales a spoke (value / count, flipped as count + 1 - value).

export function stanceCount(topic) {
  return topic?.stances?.length || 5;
}

// Returns the new inverted flag, or null when the spoke already faces that way
// or sits exactly in the middle.
export function orientationFor(direction, value, count, isInverted) {
  const middle = (count + 1) / 2;
  const display = isInverted ? count + 1 - value : value;
  if (direction === 'max') return display < middle ? value < middle : null;
  return display > middle ? value > middle : null;
}
