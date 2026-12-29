/**
 * Where an application is between the catalogue and devices: Added, Packaged, In Intune, Assigned.
 * `note` qualifies the stage (for example evidence that is stale or missing) on its own short line.
 * @param {number} reached @param {'current' | 'behind' | 'neutral'} tone @param {string} label @param {string} [note]
 */
function deliveryLane(reached, tone, label, note = '') {
  const stages = 'Delivery stages: Added, Packaged, In Intune, Assigned',
    status = esc(note ? `${label} · ${note}` : label),
    text = `<span class="delivery-lane-text"><span class="delivery-lane-label">${esc(label)}</span>${note ? `<span class="delivery-lane-note">${esc(note)}</span>` : ''}</span>`,
    bars = Array.from(
      { length: 4 },
      (_, index) => `<span class="delivery-lane-bar${index < reached ? ' reached' : ''}"></span>`,
    ).join('');
  // An application that is not in the workspace has no lane yet; empty bars on every row are noise.
  if (!reached) return `<span class="delivery-lane ${tone}">${text}</span>`;
  return `<span class="delivery-lane ${tone}" role="img" aria-label="${status}" aria-description="${stages}" title="${stages}"><span class="delivery-lane-bars" aria-hidden="true">${bars}</span><span aria-hidden="true">${text}</span></span>`;
}
