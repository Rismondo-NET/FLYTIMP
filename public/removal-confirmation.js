/** Removal dialogs use a normal button for platform configuration and rebuildable
 * files. Intune objects, accounts and irreplaceable history/credentials keep named
 * confirmation. Unknown impacts conservatively keep typing.
 * @param {'platform' | 'intune' | 'account' | 'irrecoverable'} impact
 * @param {string} value
 * @returns {string | undefined}
 */
function removalConfirmationValue(impact, value) {
  return impact === 'platform' ? undefined : value;
}
