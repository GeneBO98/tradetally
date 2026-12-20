import { Chart } from '@/lib/chartSetup'

/**
 * Horizontal bar config shared by the Avoid and Focus views: total per hour,
 * one bar per hour colored by verdict. `rows` are normalized assessment hours
 * (see utils/hourOfDayAssessment.js) already in display order.
 * side: 'loss' tooltips talk about losing, 'win' about winning.
 */
export function assessmentBarConfig({ rows, hourLabel, fmt, unit, colorOf, verdictText, side }) {
  if (!rows.length) return null
  const labels = rows.map(x => hourLabel(x.hour))
  return {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        label: unit,
        data: rows.map(x => x.total),
        backgroundColor: rows.map(colorOf),
        borderWidth: 1,
        categoryPercentage: 0.9,
        barPercentage: 0.8
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: {
          beginAtZero: true,
          title: { display: true, text: unit },
          grid: {
            color: ctx => (ctx.tick.value === 0 ? '#9ca3af' : Chart.defaults.borderColor),
            lineWidth: ctx => (ctx.tick.value === 0 ? 2 : 1)
          }
        },
        y: { grid: { display: false }, ticks: { autoSkip: false } }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: items => labels[items[0].dataIndex],
            label: ctx => `${unit}: ${fmt(rows[ctx.dataIndex].total)}`,
            afterBody: items => {
              const x = rows[items[0].dataIndex]
              const lines = [`${x.n} trades · ${x.losers} lost`]
              if (x.median != null) lines.push(`Typical trade: ${fmt(x.median)}`)
              const p = side === 'win' ? x.pWinTrimmed : x.pLossTrimmed
              if (p != null) {
                lines.push(`Typical trade still ${side === 'win' ? 'made' : 'lost'} money in ${Math.round(p * 100)}% of reshuffles`)
              }
              if (x.ci90) lines.push(`Average per trade likely ${fmt(x.ci90[0])} to ${fmt(x.ci90[1])}`)
              lines.push(`Verdict: ${verdictText(x)}`)
              return lines
            }
          }
        }
      }
    }
  }
}
