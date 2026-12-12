export function isSystemAutomationPaused(): boolean {
  const value = process.env.SYSTEM_AUTOMATION_PAUSED?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}
