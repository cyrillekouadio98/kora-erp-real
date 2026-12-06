/** Consommation aux 100 km : litres des pleins suivant le premier relevé, rapportés aux kilomètres parcourus entre le premier et le dernier plein. */
export function consumption(fills: { odometer: number | null; liters: number | null }[]) {
  const f = fills.filter((x) => x.odometer !== null && x.liters).sort((a, b) => a.odometer! - b.odometer!);
  if (f.length < 2) return null;
  const km = f[f.length - 1].odometer! - f[0].odometer!;
  if (km <= 0) return null;
  const liters = f.slice(1).reduce((s, x) => s + x.liters!, 0);
  return Math.round((liters / km) * 1000) / 10;
}
