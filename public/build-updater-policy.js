// The maintained updater policy for a profile: the one it names, otherwise the one its source identifies.
export function matchUpdaterPolicy(recipe = {}, policies = []) {
  if (recipe.updaterPolicyId) return policies.find((p) => p.id === recipe.updaterPolicyId) || null;
  const id =
    recipe.source === 'evergreen'
      ? recipe.evergreenName
      : recipe.source === 'winget'
        ? recipe.wingetId
        : '';
  if (!id) return null;
  return (
    policies.find((p) =>
      recipe.source === 'evergreen'
        ? (p.match?.evergreen || []).includes(id)
        : (p.match?.winget || []).includes(id) ||
          (p.match?.wingetPrefixes || []).some((prefix) => id.startsWith(prefix)),
    ) || null
  );
}
