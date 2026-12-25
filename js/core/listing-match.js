// Which property an Airbnb export's "Listing" title belongs to.
const norm = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// Whole words only: "Apt 1" is not part of "Apt 12 by the beach".
function containsWords(hay, needle) {
  if (!needle) return false;
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'u').test(hay);
}

export function findListingProperty(properties, listing) {
  const n = norm(listing);
  if (!n) return null;
  // Airbnb's "Listing" title is often nothing like the short internal name, so
  // an exact alias set on the property beats guessing by name.
  const exact = properties.find(p => p.airbnbListingName && norm(p.airbnbListingName) === n)
    || properties.find(p => norm(p.name) === n);
  if (exact) return exact;
  // Longest name first, so "Sea View 2" wins over "Sea View".
  return properties
    .filter(p => containsWords(n, norm(p.name)) || containsWords(norm(p.name), n))
    .sort((a, b) => norm(b.name).length - norm(a.name).length)[0] || null;
}
