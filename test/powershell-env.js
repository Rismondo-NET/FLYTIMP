/** The environment for a new PowerShell process, without the module folders of the calling one.
 * CI starts the tests from PowerShell 7. Windows PowerShell 5.1 would look there first and then
 * miss its own commands, such as Get-FileHash. Without the variable it uses its own folders. */
export function powershellEnv(extra = {}) {
  const own = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH');
  return { ...Object.fromEntries(own), ...extra };
}
