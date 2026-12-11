/* ============================================================
   FLEETLINE · overview.js (v6 — Updated Activity List layout)
   ============================================================ */
(function () {
  let ctx = null;
  const charts = {};
  let chartLibrary;
  let trendMonths = 6;

  function getChartConstructor() {
    if (!chartLibrary) chartLibrary = import('chart.js/auto').then(module => module.default);
    return chartLibrary;
  }

  function renderFleetTrend(history) {
    const canvas = document.getElementById('fleet-trend-chart');
    const summary = document.getElementById('fleet-trend-summary');
    if (!canvas) return;
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - trendMonths);
    const snapshots = Array.isArray(history)
      ? history
        .filter(snapshot => {
          const date = new Date(`${snapshot.date}T00:00:00`);
          return !Number.isNaN(date.getTime()) && date >= cutoff;
        })
        .slice()
        .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      : [];
    const mockTrend = window.FleetlineDashboardMockData?.trend || [];
    const chartRows = snapshots.length
        ? snapshots.map(snapshot => ({
          label: new Date(`${snapshot.date}T00:00:00`).toLocaleDateString('en-US', { month: 'short' }),
          compliance: Number(snapshot.total)
            ? Math.round((1 - (Number(snapshot.overdue) + Number(snapshot.dueSoon)) / Number(snapshot.total)) * 100)
            : 0
        }))
        : mockTrend.map(point => ({ label: point.month, compliance: point.compliance }));
    if (summary) {
        summary.textContent = chartRows.length
          ? `${chartRows[0].label} – ${chartRows[chartRows.length - 1].label} · Fleet compliance`
          : `No snapshots in the last ${trendMonths} months`;
    }
    const callout = document.getElementById('fleet-trend-callout');
    if (callout) {
      callout.hidden = chartRows.length === 0;
      callout.textContent = chartRows.length ? `${chartRows[chartRows.length - 1].compliance}%` : '';
    }
    const rootStyle = getComputedStyle(document.documentElement);
    const chartPrimary = rootStyle.getPropertyValue('--chart-vivid-blue').trim() || '#3b82f6';
    const chartMuted = rootStyle.getPropertyValue('--muted').trim() || '#8792a5';
    const chartText = rootStyle.getPropertyValue('--text').trim() || '#202839';
    const chartPanel = rootStyle.getPropertyValue('--panel').trim() || '#ffffff';
    const gradient = canvas.getContext('2d').createLinearGradient(0, 0, 0, 190);
    gradient.addColorStop(0, `${chartPrimary}cc`);
    gradient.addColorStop(1, `${chartPrimary}00`);

    updateChart('fleetTrend', canvas, {
      type: 'line',
      data: {
          labels: chartRows.map(point => point.label),
          datasets: [{
            label: 'PMS Compliance',
            data: chartRows.map(point => point.compliance),
            borderColor: chartPrimary,
            backgroundColor: gradient,
            pointBackgroundColor: chartPrimary,
            pointBorderColor: chartPanel,
            pointBorderWidth: 2,
            pointRadius: context => context.dataIndex === chartRows.length - 1 ? 5 : 3,
            pointHoverRadius: 7,
            tension: 0.38,
            fill: true,
            borderWidth: 3
          }]
      },
      plugins: [{
        id: 'fleet-trend-callout',
        afterUpdate(chart) {
          const callout = document.getElementById('fleet-trend-callout');
          const points = chart.getDatasetMeta(0).data;
          const lastPoint = points[points.length - 1];
          if (!callout || !lastPoint || callout.hidden) return;
          callout.style.left = `${lastPoint.x}px`;
          callout.style.top = `${lastPoint.y}px`;
          callout.style.transform = 'translate(-50%, calc(-100% - 10px))';
        }
      }],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { intersect: false, mode: 'index' },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            backgroundColor: chartPanel,
            titleColor: chartText,
            bodyColor: chartText,
            borderColor: `${chartMuted}40`,
            borderWidth: 1,
            callbacks: {
              label: context => `${context.raw}% PMS Compliance`
            }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { maxTicksLimit: 6, color: chartMuted, font: { size: 10 } },
            border: { display: false }
          },
          y: {
            min: 70,
            max: 100,
            grid: { color: `${chartMuted}24` },
            ticks: { stepSize: 10, callback: value => `${value}%`, color: chartMuted, font: { size: 10 } },
            border: { display: false }
          }
        }
      }
    });
  }

  function updateChart(key, canvas, config) {
    getChartConstructor().then(Chart => {
      if (!canvas.isConnected) return;
      if (charts[key]) {
        charts[key].data = config.data;
        charts[key].options = config.options;
        charts[key].update('none');
      } else {
        charts[key] = new Chart(canvas, config);
      }
    }).catch(error => console.error('[Fleetline] Could not render chart:', error));
  }

  function init(options) {
    ctx = options || {};
    document.getElementById('fleet-trend-period')?.addEventListener('change', event => {
      trendMonths = Number(event.target.value) === 12 ? 12 : 6;
      renderFleetTrend(ctx.getHistory ? ctx.getHistory() : []);
    });

    document.querySelectorAll('.dashboard-overview-tabs [role="tab"]').forEach(tab => {
      tab.addEventListener('click', () => {
        const showCustomers = tab.id === 'customers-tab-button';
        document.querySelectorAll('.dashboard-overview-tabs [role="tab"]').forEach(item => {
          const selected = item === tab;
          item.classList.toggle('is-active', selected);
          item.setAttribute('aria-selected', String(selected));
          item.tabIndex = selected ? 0 : -1;
        });
        document.getElementById('activity-tab-panel').hidden = showCustomers;
        document.getElementById('customers-tab-panel').hidden = !showCustomers;
      });
    });

    const metricFilters = [
      ['.metric-overdue', 'Overdue'],
      ['.metric-upcoming', 'Due Soon'],
      ['.metric-active', 'Active'],
      ['.metric-hold', 'Maintenance Hold']
    ];
    metricFilters.forEach(([selector, status]) => {
      const card = document.querySelector(selector);
      if (!card) return;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `Show ${status.toLowerCase()} vehicles`);
      card.addEventListener('click', () => {
        if (status === 'Active') showVehicleDetails({ fleetGroup: 'active' });
        else if (status === 'Maintenance Hold') showVehicleDetails({ fleetStatus: 'Maintenance Hold' });
        else showVehicleDetails({ status });
      });
      card.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        card.click();
      });
    });
    document.getElementById('chart-status-actions')?.addEventListener('click', event => {
      const button = event.target.closest('button[data-fleet-status]');
      if (button && !button.disabled) showVehicleDetails({ fleetStatuses: button.dataset.fleetStatus.split('|') });
    });
    document.getElementById('customer-list')?.addEventListener('click', event => {
      const button = event.target.closest('button[data-customer]');
      if (button && !button.disabled) showVehicleDetails({ customer: button.dataset.customer });
    });
    document.getElementById('service-status-chart')?.addEventListener('click', event => {
      const points = charts.statusMix?.getElementsAtEventForMode(
        event,
        'nearest',
        { intersect: true },
        true
      );
      if (!points?.length) return;
      const status = charts.statusMix?.data.labels[points[0].index];
      const matched = (ctx?.getVehicles?.() || []).filter(vehicle => fleetStatusGroup(vehicle) === status);
      if (status) showVehicleDetails({ fleetIds: matched.map(vehicle => vehicle.id), title: status });
    });

    const detailsDialog = document.getElementById('overview-detail-dialog');
    document.getElementById('overview-detail-close')?.addEventListener('click', () => detailsDialog?.close());
    detailsDialog?.addEventListener('click', event => {
      if (event.target === detailsDialog) detailsDialog.close();
    });
  }

  function showVehicleDetails({ status, customer, fleetStatus, fleetStatuses, fleetGroup, fleetIds, title: customTitle }) {
    const dialog = document.getElementById('overview-detail-dialog');
    const title = document.getElementById('overview-detail-title');
    const summary = document.getElementById('overview-detail-summary');
    const list = document.getElementById('overview-detail-list');
    if (!dialog || !title || !summary || !list) return;

    const vehicles = (ctx?.getVehicles?.() || []).filter(vehicle => {
      if (fleetIds && !fleetIds.includes(vehicle.id)) return false;
      if (fleetStatus && vehicle.fleetStatus !== fleetStatus) return false;
      if (fleetStatuses && !fleetStatuses.includes(fleetStatusGroup(vehicle))) return false;
      if (fleetGroup === 'active' && fleetStatusGroup(vehicle) !== 'Active') return false;
      if (status) {
        if (vehicle.fleetStatus === 'Retired') return false;
        if (vehicle.fleetStatus === 'Maintenance Hold') return false;
        const bucket = bucketOf(vehicle);
        const labels = {
          complete: 'Complete',
          'on-track': 'On Track',
          'due-soon': 'Due Soon',
          overdue: 'Overdue'
        };
        if (labels[bucket] !== status) return false;
      }
      if (customer !== undefined && String(vehicle.customer ?? '').trim() !== customer) return false;
      return true;
    });

    const escape = window.FleetUtils.escapeHtml;
    const heading = customer !== undefined ? customer || 'Unassigned' : customTitle || status;
    title.textContent = customer !== undefined ? heading : `${heading || 'Fleet'} vehicles`;
    document.getElementById('overview-detail-kicker').textContent =
      customer !== undefined ? 'CUSTOMER FLEET' : fleetStatus || fleetStatuses || fleetGroup || fleetIds ? 'FLEET STATUS' : 'MAINTENANCE STATUS';
    summary.textContent = `${formatNum(vehicles.length)} vehicle${vehicles.length === 1 ? '' : 's'} · click a vehicle to view its profile`;

    list.innerHTML = vehicles.length
      ? vehicles.map(vehicle => {
        const label = vehicle.plate || vehicle.model || 'Vehicle';
        const customerName = vehicle.customer || 'Unassigned';
        const detail = [
          customerName,
          vehicle.model,
          vehicle.nextMilestone,
          vehicle.odometer !== '' && vehicle.odometer != null ? `${formatNum(vehicle.odometer)} km` : ''
        ].filter(Boolean).join(' · ');
        return `<li><button class="overview-detail-vehicle" type="button" data-vehicle-id="${escape(vehicle.id)}">
          <span class="overview-detail-vehicle-icon"><i data-lucide="truck"></i></span>
          <span class="overview-detail-vehicle-copy"><strong>${escape(label)}</strong><span>${escape(detail)}</span></span>
          <i data-lucide="arrow-up-right" class="overview-detail-vehicle-arrow"></i>
        </button></li>`;
      }).join('')
      : '<li class="overview-detail-empty">No vehicles match this selection.</li>';

    list.querySelectorAll('[data-vehicle-id]').forEach(button => {
      button.addEventListener('click', () => {
        const vehicle = vehicles.find(item => String(item.id) === button.dataset.vehicleId);
        if (!vehicle) return;
        dialog.close();
        window.Fleetline?.openVehicleDrawer?.(vehicle);
      });
    });

    if (!dialog.open) dialog.showModal();
    window.lucide?.createIcons();
  }

  /* ---------- Aggregation helpers ---------- */

  function bucketOf(v) {
    if (v.fleetStatus === 'Retired') return 'retired';
    return window.FleetUtils.getDerivedServiceStatus(v).overviewBucket;
  }

  function fleetStatusGroup(vehicle) {
    if (vehicle.fleetStatus === 'Retired') return 'Retired';
    if (vehicle.fleetStatus === 'Maintenance Hold') return 'Maintenance Hold';
    if (vehicle.fleetStatus === 'In Service - Due PM') return 'In Service - Due PM';
    return 'Active';
  }

  function fleetHealthScore(vehicles) {
    if (!vehicles.length) return 0;
    const active = vehicles.filter(v => v.fleetStatus !== 'Retired');
    if (!active.length) return 100;
    let score = 0;
    active.forEach(v => {
      const b = bucketOf(v);
      if (b === 'complete' || b === 'on-track') score += 100;
      else if (b === 'due-soon') score += 60;
      else if (b === 'overdue') score += 20;
    });
    return Math.round(score / active.length);
  }

  function daysUntil(dateStr) {
    if (!dateStr) return null;
    const m = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isNaN(d.getTime())) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return Math.round((d - today) / 86400000);
  }

  function formatNum(n) {
    if (n === '' || n === null || n === undefined) return '—';
    return Number(n).toLocaleString('en-US');
  }

  function buildSparkline(history, field) {
    if (!Array.isArray(history) || !history.length) return [];
    const sorted = history.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return sorted.slice(-30).map(h => Number(h[field]) || 0);
  }

  /* ---------- Renderers ---------- */

  function renderMetrics(vehicles) {
    const mock = window.FleetlineDashboardMockData;
    const useMockData = vehicles.length === 0 && mock?.metrics;
    const total = useMockData ? mock.metrics.total : vehicles.length;
    const active = useMockData ? mock.metrics.active : vehicles.filter(v => fleetStatusGroup(v) === 'Active').length;
    const hold = useMockData ? mock.metrics.hold : vehicles.filter(v => v.fleetStatus === 'Maintenance Hold').length;
    const eligible = vehicles.filter(v => v.fleetStatus !== 'Retired' && v.fleetStatus !== 'Maintenance Hold');
    const overdue = useMockData ? mock.metrics.overdue : eligible.filter(v => bucketOf(v) === 'overdue').length;
    const dueSoon = useMockData ? mock.metrics.due : eligible.filter(v => bucketOf(v) === 'due-soon').length;

    const score = useMockData ? mock.metrics.compliance : fleetHealthScore(vehicles);

    const scoreEl = document.querySelector('#health-score-value');
    if (scoreEl) scoreEl.textContent = String(score);
    const statusEl = document.querySelector('#health-score-status');
    if (statusEl) statusEl.textContent = useMockData ? '+2% vs last period' : 'PMS compliance health';
    const ring = document.querySelector('#health-ring-bar');
    if (ring) {
      const r = 18, circ = 2 * Math.PI * r;
      ring.style.strokeDasharray = String(circ);
      ring.style.strokeDashoffset = String(circ - (score / 100) * circ);
      ring.dataset.tone = score >= 85 ? 'green' : score >= 50 ? 'amber' : 'red';
    }

    setText('#metric-total', formatNum(total));
    setText('#metric-active', formatNum(active));
    setText('#metric-hold', formatNum(hold));
    setText('#metric-overdue', formatNum(overdue));
    setText('#metric-upcoming', formatNum(dueSoon));

    const hist = ctx.getHistory ? ctx.getHistory() : [];
    if (useMockData && mock?.changes) {
      setText('#delta-total', mock.changes.total);
      setText('#delta-active', mock.changes.active);
      setText('#delta-hold', mock.changes.hold);
      setText('#delta-upcoming', mock.changes.due);
    } else {
      const sortedHist = Array.isArray(hist)
        ? hist.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)))
        : [];
      const latest = sortedHist[sortedHist.length - 1];
      const previous = sortedHist[sortedHist.length - 2];
      setText('#delta-active', '—');
      setText('#delta-hold', '—');
      if (latest && previous) {
        setDelta('#delta-total', Number(latest.total) - Number(previous.total));
        setDelta('#delta-overdue', Number(latest.overdue) - Number(previous.overdue), true);
        setDelta('#delta-upcoming', Number(latest.dueSoon) - Number(previous.dueSoon), true);
      } else {
        setText('#delta-total', '—');
        setText('#delta-overdue', 'Action needed');
        setText('#delta-upcoming', '—');
      }
    }

    const overdueCard = document.querySelector('.metric-overdue');
    if (overdueCard) overdueCard.dataset.hasAlert = String(overdue > 0);

    drawSparkline('spark-total', buildSparkline(hist, 'total'));
    drawSparkline('spark-overdue', buildSparkline(hist, 'overdue'));
    drawSparkline('spark-upcoming', buildSparkline(hist, 'dueSoon'));
  }

  function setText(sel, txt) { const el = document.querySelector(sel); if (el) el.textContent = txt; }

  function setDelta(sel, diff, invertGood = false) {
    const el = document.querySelector(sel);
    if (!el) return;
    const value = Number(diff) || 0;
    const arrow = value > 0 ? '↑' : value < 0 ? '↓' : '—';
    el.textContent = `${arrow} ${Math.abs(value)}`;
    el.classList.remove('delta-up', 'delta-down', 'delta-flat');
    if (value === 0) el.classList.add('delta-flat');
    else if ((value > 0) !== invertGood) el.classList.add('delta-up');
    else el.classList.add('delta-down');
  }

  function drawSparkline(canvasId, values) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!values || values.length < 2) { canvas.style.display = 'none'; return; }
    canvas.style.display = 'block';
    updateChart(canvasId, canvas, {
      type: 'line',
      data: {
        labels: values.map((_, i) => i),
        datasets: [{
          data: values,
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0.35,
          fill: true,
          backgroundColor: 'rgba(79, 145, 247, 0.12)',
          borderColor: 'rgba(79, 145, 247, 0.85)'
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: { x: { display: false }, y: { display: false } }
      }
    });
  }

  function renderStatusMix(vehicles) {
    const mock = window.FleetlineDashboardMockData;
    const labels = ['In Service - Due PM', 'Active', 'Maintenance Hold', 'Retired'];
    const groups = labels.map(label => vehicles.filter(vehicle => fleetStatusGroup(vehicle) === label));
    const counts = vehicles.length
      ? groups.map(group => group.length)
      : labels.map(label => mock?.status?.find(item => item.label === label)?.count || 0);

    const canvas = document.getElementById('service-status-chart');
    if (!canvas) return;
    const rootStyle = getComputedStyle(document.documentElement);
    const chartMuted = rootStyle.getPropertyValue('--muted').trim() || '#8792a5';
    const chartText = rootStyle.getPropertyValue('--text').trim() || '#202839';
    const chartPanel = rootStyle.getPropertyValue('--panel').trim() || '#ffffff';
    const statusColors = [
      rootStyle.getPropertyValue('--status-due').trim() || '#ff365e',
      rootStyle.getPropertyValue('--status-active').trim() || '#28c77b',
      rootStyle.getPropertyValue('--status-hold').trim() || '#ff9f1c',
      rootStyle.getPropertyValue('--status-retired').trim() || '#06b6d4'
    ];
    const total = counts.reduce((sum, count) => sum + count, 0);
    const centerVal = document.getElementById('pie-center-value');
    const centerCap = document.getElementById('pie-center-caption');
    if (centerVal) centerVal.textContent = formatNum(total);
    if (centerCap) centerCap.textContent = 'Total';

    const statusActions = document.getElementById('chart-status-actions');
    statusActions?.querySelectorAll('button[data-fleet-status]').forEach(button => {
      const selectedGroup = button.dataset.fleetStatus === 'Active In-Service' ? 'Active' : button.dataset.fleetStatus;
      const count = counts[labels.indexOf(selectedGroup)] ?? 0;
      const countEl = button.querySelector('strong');
      if (countEl) countEl.textContent = formatNum(count);
      const percentEl = button.querySelector('small');
      if (percentEl) percentEl.textContent = `${total ? Math.round(count / total * 100) : 0}%`;
      button.disabled = vehicles.length > 0 && count === 0;
      button.setAttribute('aria-label', `View ${count} ${selectedGroup.toLowerCase()} vehicles`);
    });

    updateChart('statusMix', canvas, {
      type: 'doughnut',
      data: {
        labels,
        datasets: [{
          data: counts,
          backgroundColor: statusColors,
          borderColor: chartPanel,
          borderWidth: 4,
          borderRadius: 5,
          spacing: 2,
          hoverOffset: 7
        }]
      },
      options: {
        cutout: '74%',
        animation: { animateRotate: true, duration: 800 },
        onHover: (event, elements) => {
          if (event.native?.target) event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            backgroundColor: chartPanel,
            titleColor: chartText,
            bodyColor: chartText,
            borderColor: `${chartMuted}40`,
            borderWidth: 1
          }
        }
      }
    });
  }

  function renderAttentionList(vehicles) {
    const list = document.getElementById('attention-list');
    if (!list) return;

    const attention = vehicles
      .filter(v => v.fleetStatus !== 'Retired' && ['overdue', 'due-soon'].includes(bucketOf(v)))
      .map(v => ({
        v,
        bucket: bucketOf(v),
        km: v.threshold !== '' && v.threshold != null && v.odometer !== '' && v.odometer != null
          ? Number(v.threshold) - Number(v.odometer)
          : null,
        days: daysUntil(v.dueDate)
      }))
      .sort((a, b) => {
        const statusOrder = Number(a.bucket !== 'overdue') - Number(b.bucket !== 'overdue');
        if (statusOrder) return statusOrder;
        if (a.days !== null && b.days !== null && a.days !== b.days) return a.days - b.days;
        return (a.km ?? Number.POSITIVE_INFINITY) - (b.km ?? Number.POSITIVE_INFINITY);
      })
      .slice(0, 5);

    if (!attention.length) {
      list.innerHTML = '<li class="attention-empty"><i data-lucide="check-circle-2"></i> No overdue or upcoming vehicles — nice work!</li>';
      return;
    }

    list.innerHTML = attention.map(({ v, bucket, km, days }) => {
      const overdue = bucket === 'overdue';
      const dateLabel = days === null ? '' : days < 0
        ? `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} overdue`
        : days === 0 ? 'Due today' : `Due in ${days} day${days === 1 ? '' : 's'}`;
      const kmLabel = km !== null && Number.isFinite(km)
        ? `${formatNum(Math.abs(km))} km ${km < 0 ? 'past due' : 'remaining'}`
        : '';
      const badgeLabel = overdue
        ? days !== null && days < 0 ? dateLabel : km < 0 ? kmLabel : 'Overdue'
        : dateLabel || kmLabel || 'Due soon';
      const targetStr = `${v.nextMilestone || 'Service'} · ${formatNum(v.threshold)} km`;
      const escape = window.FleetUtils.escapeHtml;
      return `<li><button class="attention-row ${overdue ? 'is-overdue' : 'is-due-soon'}" type="button" data-vehicle-id="${escape(v.id)}" aria-label="${escape(`${overdue ? 'Overdue' : 'Due soon'}: ${v.model || 'Vehicle'}, ${v.customer || 'Unknown'}. ${badgeLabel}`)}">
        <span class="attention-dot"></span>
        <div class="attention-main-single">
          <span class="attention-customer">${escape(v.customer || 'Unknown')}</span>
          <strong class="attention-plate">${escape(v.plate || v.model || '—')}</strong>
          <span class="attention-target">Due at ${escape(targetStr)}</span>
        </div>
        <div class="attention-badges">
          <span class="attention-badge ${overdue ? 'is-red' : 'is-orange'}">${escape(badgeLabel)}</span>
          ${dateLabel && kmLabel ? `<span class="attention-badge ${overdue ? 'is-red' : 'is-orange'}">${escape(kmLabel)}</span>` : ''}
        </div>
      </button></li>`;
    }).join('');

    list.querySelectorAll('.attention-row').forEach(btn => {
      btn.addEventListener('click', () => {
        const v = vehicles.find(x => x.id === btn.dataset.vehicleId);
        if (v && window.Fleetline?.openVehicleDrawer) window.Fleetline.openVehicleDrawer(v);
      });
    });
  }

  function renderRecentActivity(serviceLog, vehicles = [], failed = false) {
    const list = document.getElementById('recent-activity-list');
    if (!list) return;

    const escape = window.FleetUtils.escapeHtml;
    const completed = (Array.isArray(serviceLog) ? serviceLog : []).map(entry => ({
      kind: 'completed',
      title: `${entry.milestone || 'Service'} Completed`,
      unit: entry.plate || entry.model || '—',
      detail: [entry.customer || 'Unknown', entry.odometer !== '' && entry.odometer != null ? `${formatNum(entry.odometer)} km` : ''].filter(Boolean).join(' · '),
      timestamp: entry.completedAt || '',
      icon: 'check-circle-2',
      tone: 'green'
    }));

    const active = (Array.isArray(vehicles) ? vehicles : [])
      .filter(v => ['Scheduled', 'In Progress'].includes(String(v.workStatus || '').trim()))
      .map(v => {
        const inProgress = String(v.workStatus).trim() === 'In Progress';
        const scheduled = v.scheduledDate ? new Date(`${v.scheduledDate}T00:00:00`) : null;
        return {
          kind: inProgress ? 'in-progress' : 'scheduled',
          title: inProgress ? 'Service In Progress' : 'Service Scheduled',
          unit: v.plate || v.model || '—',
          detail: [v.customer || 'Unknown', v.currentPmsTicket || v.nextMilestone || ''].filter(Boolean).join(' · '),
          timestamp: v.updatedAt || v.scheduledDate || '',
          timeLabel: inProgress ? 'In progress' : (scheduled && !Number.isNaN(scheduled.getTime()) ? scheduled.toLocaleDateString() : 'Scheduled'),
          icon: inProgress ? 'wrench' : 'calendar-clock',
          tone: inProgress ? 'blue' : 'amber'
        };
      });

    const recent = [...completed, ...active]
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
      .slice(0, 8);

    if (!recent.length) {
      list.innerHTML = failed
        ? `<li class="attention-empty"><i data-lucide="inbox"></i> Service schedule activity is unavailable.</li>`
        : `<li class="attention-empty"><i data-lucide="inbox"></i> No completed, in-progress, or scheduled services.</li>`;
      return;
    }

    list.innerHTML = recent.map(item => `<li class="activity-row">
      <span class="activity-dot tone-${item.tone}"><i data-lucide="${item.icon}"></i></span>
      <div class="activity-main-single">
        <strong class="activity-customer">${escape(item.title)}</strong>
        <span class="activity-plate">${escape(item.unit)}</span>
        <span class="activity-desc">${escape(item.detail)}</span>
      </div>
      <span class="activity-when">${escape(item.timeLabel || (item.timestamp ? timeAgo(new Date(item.timestamp)) : '—'))}</span>
    </li>`).join('');
    window.lucide?.createIcons();
  }

  function timeAgo(d) {
    const ms = Date.now() - d.getTime();
    const min = Math.floor(ms / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function renderCustomerBreakdown(vehicles) {
    const list = document.getElementById('customer-list');
    const summary = document.getElementById('customer-summary');
    if (!list || !summary) return;

    const customers = new Map();
    vehicles.forEach(vehicle => {
      const rawCustomer = String(vehicle.customer ?? '');
      const key = rawCustomer.trim() ? rawCustomer : '';
      const name = key.trim() || 'Unassigned';
      let customer = customers.get(key);
      if (!customer) {
        customer = { key, name, isUnassigned: !key, total: 0, active: 0, retired: 0, complete: 0, onTrack: 0, dueSoon: 0, overdue: 0 };
        customers.set(key, customer);
      }
      customer.total++;
      if (vehicle.fleetStatus === 'Retired') {
        customer.retired++;
      } else {
        customer.active++;
        const bucket = bucketOf(vehicle);
        if (bucket === 'complete') customer.complete++;
        else if (bucket === 'on-track') customer.onTrack++;
        else if (bucket === 'due-soon') customer.dueSoon++;
        else if (bucket === 'overdue') customer.overdue++;
      }
    });

    const assigned = [...customers.values()].filter(customer => !customer.isUnassigned);
    const unassigned = customers.get('');
    const largest = assigned.slice().sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))[0];
    const assignedTotal = assigned.reduce((total, customer) => total + customer.total, 0);
    const escape = window.FleetUtils.escapeHtml;
    summary.innerHTML = `
      <div class="customer-summary-item">
        <span>Customers</span><strong>${formatNum(assigned.length)}</strong>
      </div>
      <div class="customer-summary-item">
        <span>Largest account</span>
        <strong title="${escape(largest?.name || '—')}">${escape(largest?.name || '—')}</strong>
        <small>${largest ? `${formatNum(largest.total)} vehicles · ${Math.round(largest.total / assignedTotal * 100)}% of assigned fleet` : 'No assigned vehicles'}</small>
      </div>
      <div class="customer-summary-item">
        <span>Unassigned</span><strong>${formatNum(unassigned?.total || 0)}</strong>
      </div>`;

    if (!customers.size) {
      list.innerHTML = '<li class="customer-empty">No vehicles to summarize yet.</li>';
      return;
    }

    const sortedCustomers = [...customers.values()].sort((a, b) => {
      if (a.isUnassigned) return 1;
      if (b.isUnassigned) return -1;
      return b.total - a.total || a.name.localeCompare(b.name);
    });
    list.innerHTML = sortedCustomers.map(customer => {
      const share = vehicles.length ? Math.round(customer.total / vehicles.length * 100) : 0;
      const name = escape(customer.name);
      const customerKey = escape(customer.key);
      const detail = `${formatNum(customer.active)} active · ${formatNum(customer.retired)} retired · ${share}% of fleet`;
      const content = `<span class="customer-row-top"><strong>${name}</strong><span>${formatNum(customer.total)} vehicle${customer.total === 1 ? '' : 's'}</span></span>
        <span class="customer-row-bottom" aria-label="Complete ${customer.complete}, on track ${customer.onTrack}, due soon ${customer.dueSoon}, overdue ${customer.overdue}">
          <span class="customer-status-count is-complete" title="Complete"><i></i>C ${formatNum(customer.complete)}</span>
          <span class="customer-status-count is-on-track" title="On track"><i></i>T ${formatNum(customer.onTrack)}</span>
          <span class="customer-status-count is-due-soon" title="Due soon"><i></i>S ${formatNum(customer.dueSoon)}</span>
          <span class="customer-status-count is-overdue" title="Overdue"><i></i>O ${formatNum(customer.overdue)}</span>
        </span>`;
      return `<li><button class="customer-row${customer.isUnassigned ? ' is-unassigned' : ''}" type="button" data-customer="${customerKey}" aria-label="Show ${name}: ${detail}">${content}</button></li>`;
    }).join('');
  }

  /* ---------- Main render ---------- */

  function render() {
    if (!ctx || !ctx.getVehicles) return;
    const vehicles = ctx.getVehicles() || [];
    const serviceLog = ctx.getServiceLog ? ctx.getServiceLog() : [];
    const serviceLogFailed = ctx.getServiceLogLoadFailed ? ctx.getServiceLogLoadFailed() : false;

    renderMetrics(vehicles);
    renderStatusMix(vehicles);
    renderFleetTrend(ctx.getHistory ? ctx.getHistory() : []);
    renderRecentActivity(serviceLog, vehicles, serviceLogFailed);
    renderCustomerBreakdown(vehicles);

  }

  window.OverviewView = { init, render };
})();