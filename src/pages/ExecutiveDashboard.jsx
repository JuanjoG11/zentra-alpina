import React, { useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import useStore from '../store/useStore';
import { getFilteredData, calculateKPIs, countCalendarBusinessDays, getDiasHabiles, getPresupuestoCanalMes } from '../utils/calculations';

import { formatCurrency, formatPercent, formatShortCurrency } from '../utils/formatters';
import GlassCard from '../components/ui/GlassCard';
import {
  BILineChart,
  BIStackedBarChart,
  BIDonutChart,
  BIGaugeChart,
  BIWaterfallChart,
  BIFunnelChart,
  BIZoneRankingChart
} from '../components/charts/BICharts';
import {
  DollarSign,
  TrendingUp,
  TrendingDown,
  ShoppingBag,
  Percent,
  ArrowUpRight,
  ArrowDownRight,
  UserCheck,
  Building,
  MapPin,
  CalendarDays,
  CheckCircle2,
  XCircle,
  AlertCircle,
  ChevronUp,
  ChevronDown,
  Minus,
  Monitor
} from 'lucide-react';

// ─── Semáforo helpers ────────────────────────────────────────────────
const trafficLight = (pct) => {
  if (pct >= 1.0)  return { color: 'text-emerald-700', bg: 'bg-emerald-50/90', border: 'border-emerald-200', Icon: CheckCircle2,  label: 'Cumplido' };
  if (pct >= 0.80) return { color: 'text-amber-700',   bg: 'bg-amber-50/90',   border: 'border-amber-200',   Icon: AlertCircle,    label: 'En riesgo' };
  return             { color: 'text-rose-700',    bg: 'bg-rose-50/90',    border: 'border-rose-200',    Icon: XCircle,        label: 'Crítico'   };
};

// ─── Configuración por período — presupuesto desde fuente única en calculations.js
const DailySalesTable = ({ salesDaily, workDay, periodoConfig, periodo }) => {
  const [showAll, setShowAll] = useState(false);
  // Presupuesto: usar el que viene de las zonas (kpis.totalBudget), o la fuente única si no hay zonas
  const presupuesto = periodoConfig?.presupuesto || getPresupuestoCanalMes(periodo);
  // Días hábiles siempre desde la fuente única
  const diasHabiles = getDiasHabiles(periodo);

  const META_DIARIA    = diasHabiles > 0 && presupuesto > 0 ? presupuesto / diasHabiles : 0;
  const META_ACUMULADA = META_DIARIA * workDay;

  const rows = [...salesDaily]
    .filter(d => d.fecha && d.fecha !== 'general' && !isNaN(new Date(d.fecha).getTime()))
    .sort((a, b) => new Date(b.fecha) - new Date(a.fecha));

  const displayed = showAll ? rows : rows.slice(0, 8);

  // Totales reales acumulados
  const totalAcumulado = rows.reduce((s, d) => s + (d.total || 0), 0);
  const vsMetaAcum     = META_ACUMULADA > 0 ? totalAcumulado / META_ACUMULADA : 0;
  const tlAcum         = trafficLight(vsMetaAcum);
  const TlAcumIcon     = tlAcum.Icon;

  if (rows.length === 0) return (
    <p className="text-slate-600 text-sm text-center py-8">Sin datos de ventas diarias cargados.</p>
  );

  return (
    <div className="space-y-3">
      {/* ── Resumen acumulado ── */}
      <div className={`rounded-xl border ${tlAcum.border} ${tlAcum.bg} px-4 py-3 shadow-xs`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <p className="text-[10px] font-extrabold uppercase tracking-widest text-slate-600">
              Acumulado real · Día hábil {workDay}/{diasHabiles}
            </p>
            <p className="text-xl font-black text-slate-900 mt-0.5">{formatCurrency(totalAcumulado)}</p>
            <p className="text-[10px] text-slate-600 mt-0.5 font-medium">
              Meta acumulada: <span className="text-slate-900 font-bold">{formatCurrency(META_ACUMULADA)}</span>
              &nbsp;·&nbsp; Meta día: <span className="text-slate-900 font-bold">{formatShortCurrency(META_DIARIA)}</span>
            </p>
          </div>
          <div className="flex flex-col items-end gap-1 shrink-0">
            <div className={`flex items-center gap-1.5 text-sm font-extrabold ${tlAcum.color}`}>
              <TlAcumIcon className="h-4 w-4" />
              {formatPercent(vsMetaAcum)} de meta acumulada
            </div>
            <div className="w-36 h-2 bg-slate-200 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  vsMetaAcum >= 1 ? 'bg-emerald-500' : vsMetaAcum >= 0.8 ? 'bg-amber-500' : 'bg-rose-500'
                }`}
                style={{ width: `${Math.min(vsMetaAcum * 100, 100)}%` }}
              />
            </div>
            <p className="text-[10px] text-slate-600 font-medium">{workDay} de {diasHabiles} días hábiles</p>
          </div>
        </div>
      </div>

      {/* ── Encabezado tabla ── */}
      <div className="hidden sm:grid sm:grid-cols-[1fr_1fr_1fr_80px_72px] gap-x-3 px-3 pb-1 border-b border-slate-200">
        {['Fecha','Contado','Crédito','Total día','vs Meta'].map(h => (
          <span key={h} className="text-[10px] font-bold uppercase tracking-wider text-slate-600">{h}</span>
        ))}
      </div>

      <div className="space-y-1.5">
        {displayed.map((d, i) => {
          const dateObj = new Date(d.fecha);
          const label = dateObj.toLocaleDateString('es-CO', { weekday: 'short', day: '2-digit', month: 'short' });
          const pct = META_DIARIA > 0 ? d.total / META_DIARIA : 0;
          const tl = trafficLight(pct);
          const TlIcon = tl.Icon;

          return (
            <div key={i} className={`rounded-xl border ${tl.border} ${tl.bg} hover:shadow-md transition-all px-3 py-2.5 shadow-xs`}>
              <div className="hidden sm:grid sm:grid-cols-[1fr_1fr_1fr_80px_72px] gap-x-3 items-center">
                <span className="text-xs font-bold text-slate-900 capitalize">{label}</span>
                <span className="text-xs text-emerald-700 font-bold">{formatShortCurrency(d.contado)}</span>
                <span className="text-xs text-amber-700 font-bold">{formatShortCurrency(d.credito)}</span>
                <span className="text-xs font-black text-slate-900">{formatShortCurrency(d.total)}</span>
                <div className="flex items-center gap-1">
                  <TlIcon className={`h-3.5 w-3.5 shrink-0 ${tl.color}`} />
                  <span className={`text-[10px] font-bold ${tl.color}`}>{formatPercent(pct)}</span>
                </div>
              </div>
              <div className="sm:hidden flex items-center justify-between">
                <div>
                  <span className="text-xs font-bold text-slate-900 capitalize">{label}</span>
                  <p className="text-[10px] text-slate-600 mt-0.5">
                    <span className="text-emerald-700 font-semibold">{formatShortCurrency(d.contado)}</span>
                    <span className="mx-1 text-slate-600">+</span>
                    <span className="text-amber-700 font-semibold">{formatShortCurrency(d.credito)}</span>
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-black text-slate-900">{formatShortCurrency(d.total)}</p>
                  <div className="flex items-center justify-end gap-1 mt-0.5">
                    <TlIcon className={`h-3 w-3 ${tl.color}`} />
                    <span className={`text-[10px] font-bold ${tl.color}`}>{formatPercent(pct)}</span>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {rows.length > 8 && (
        <button
          onClick={() => setShowAll(v => !v)}
          className="w-full text-center text-xs text-slate-600 hover:text-slate-700 py-2 flex items-center justify-center gap-1 transition-colors"
        >
          {showAll ? <><ChevronUp className="h-3.5 w-3.5"/>Ver menos</> : <><ChevronDown className="h-3.5 w-3.5"/>Ver todos ({rows.length} días)</>}
        </button>
      )}
    </div>
  );
};

// ─── Main Dashboard ───────────────────────────────────────────────────
const ExecutiveDashboard = () => {
  const dbData = useStore(state => state.dbData);
  const filters = useStore();
  const navigate = useNavigate();
  const currentWorkDay  = useStore(state => state.currentWorkDay);
  const selectedPeriod  = useStore(state => state.selectedPeriod);

  // Date range filter (local state — no afecta otros módulos)
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo,   setDateTo]   = useState('');

  // Apply date filter to salesDaily before calculating KPIs
  const filteredDbData = useMemo(() => {
    const from = dateFrom ? new Date(dateFrom) : null;
    const to   = dateTo   ? new Date(dateTo)   : null;

    // Cortar salesDaily y returnsDaily al día hábil configurado (currentWorkDay)
    // Si workDay = 16, solo incluir los primeros 16 días hábiles del período
    const wd = currentWorkDay > 0 ? currentWorkDay : 0;
    const cutByWorkDay = (rows) => {
      if (!wd) return rows;
      // Ordenar por fecha y tomar solo los primeros `wd` días únicos con ventas
      const sorted = [...rows].sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
      const uniqueDays = [];
      const seen = new Set();
      for (const row of sorted) {
        if (!seen.has(row.fecha)) { seen.add(row.fecha); uniqueDays.push(row.fecha); }
      }
      const allowedDays = new Set(uniqueDays.slice(0, wd));
      return rows.filter(r => allowedDays.has(r.fecha));
    };

    const salesFiltered = cutByWorkDay(dbData.salesDaily || []);
    const returnsFiltered = cutByWorkDay(dbData.returnsDaily || []);

    const applyDateRange = (rows) => {
      if (!from && !to) return rows;
      return rows.filter(d => {
        const dt = new Date(d.fecha);
        if (isNaN(dt.getTime())) return false;
        if (from && dt < from) return false;
        if (to   && dt > to)   return false;
        return true;
      });
    };

    return {
      ...dbData,
      salesDaily:   applyDateRange(salesFiltered),
      returnsDaily: applyDateRange(returnsFiltered),
    };
  }, [dbData, dateFrom, dateTo, currentWorkDay]);

  const filteredData = getFilteredData(filteredDbData, filters);
  const kpis = calculateKPIs(filteredData);

  // Period label from data — usa selectedPeriod como fallback si no hay datos
  const activePeriodLabel = useMemo(() => {
    const months = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
    const parts = (selectedPeriod || '').match(/^(\d{4})-(\d{2})$/);
    if (parts) return `${months[parseInt(parts[2], 10) - 1]} ${parts[1]}`;
    return selectedPeriod || 'Sin datos';
  }, [selectedPeriod]);

  // Clear date filter
  const clearDates = () => { setDateFrom(''); setDateTo(''); };

  // workDay: usa el configurado manualmente/sincronizado o lo detecta calendario laboral
  const workDay = useMemo(() => {
    if (currentWorkDay > 0) return currentWorkDay;
    return countCalendarBusinessDays(filteredData.salesDaily);
  }, [currentWorkDay, filteredData.salesDaily]);


  // Configuración del período — presupuesto desde zonas (kpis.totalBudget) o fuente única
  const periodoConfig = {
    presupuesto: kpis.totalBudget > 0 ? kpis.totalBudget : getPresupuestoCanalMes(selectedPeriod),
  };
  // Daily net sales for the current work day (only for July)
  const dailyNetSales = useMemo(() => {
    const { salesDaily, returnsDaily, clientReturns, expiryClientReturns } = filteredData;
    const period = selectedPeriod;
    const [year, month] = period.split('-');
    const day = workDay;
    const dateStr = `${day}/${parseInt(month)}/${year}`;
    let gross = 0;
    let returns = 0;
    (salesDaily || []).forEach(d => {
      if (d.fecha === dateStr) gross += d.total || 0;
    });
    (returnsDaily || []).forEach(d => {
      if (d.fecha === dateStr) returns += d.devoluciones || 0;
    });
    (clientReturns || []).forEach(c => {
      if (c.fecha === dateStr) returns += c.valor || 0;
    });
    (expiryClientReturns || []).forEach(c => {
      if (c.fecha === dateStr) returns += c.valor || 0;
    });
    return gross - returns;
  }, [filteredData, workDay, selectedPeriod]);

  const kpiCards = [
    {
      title: 'Ventas Brutas',
      value: formatCurrency(kpis.totalSales),
      subtitle: `Día hábil ${workDay} de ${getDiasHabiles(selectedPeriod)} · ${activePeriodLabel}`,
      icon: DollarSign,
      color: 'from-blue-500/20 to-cyan-500/20',
      iconColor: 'text-blue-400',
      badge: kpis.growth,
      badgeLabel: 'vs año anterior',
      trend: kpis.growth > 0 ? 'up' : 'down'
    },
    {
      title: 'Ventas Netas',
      value: formatCurrency(kpis.netSales),
      subtitle: 'Ventas menos Devoluciones',
      icon: ShoppingBag,
      color: 'from-emerald-500/20 to-teal-500/20',
      iconColor: 'text-emerald-400',
      badge: kpis.compliance,
      badgeLabel: 'cumplimiento meta',
      trend: kpis.compliance >= 1 ? 'up' : 'down'
    },
    {
      title: 'Dev. Total',
      value: formatCurrency(kpis.totalReturns),
      subtitle: `${formatPercent(kpis.totalSales > 0 ? kpis.totalReturns / kpis.totalSales : 0)} del total bruto`,
      icon: TrendingDown,
      color: 'from-rose-500/20 to-pink-500/20',
      iconColor: 'text-rose-400',
      badge: kpis.totalSales > 0 ? kpis.totalReturns / kpis.totalSales : 0,
      badgeLabel: 'tasa devolución total',
      trend: 'alert'
    },
    {
      title: 'Ticket Promedio',
      value: formatCurrency(kpis.averageTicket),
      subtitle: `Sobre ${kpis.totalFacturas.toLocaleString('es-CO')} facturas`,
      icon: Percent,
      color: 'from-amber-500/20 to-orange-500/20',
      iconColor: 'text-amber-400',
      badge: undefined,
      badgeLabel: 'Monto promedio por factura',
      trend: 'neutral'
    }
  ];

  const devRate = kpis.totalSales > 0 ? kpis.totalReturns / kpis.totalSales : 0;
  const isDevAlert = false; // Desactivado temporalmente por solicitud

  return (
    <div className="space-y-6">

      {/* ── Header ── */}
      <div className="flex flex-col gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-slate-900">Dashboard Ejecutivo</h1>
          <p className="text-slate-600 text-xs md:text-sm mt-1 font-medium">
            Análisis consolidado · Alpina Eje Cafetero · {activePeriodLabel}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Botón Modo TV */}
          <button
            onClick={() => navigate('/tv')}
            className="flex items-center gap-2 px-3 md:px-4 py-2 md:py-2.5 rounded-lg md:rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white font-bold text-xs md:text-sm transition-all shadow-md hover:shadow-lg"
            title="Activar modo presentación TV"
          >
            <Monitor className="h-3.5 w-3.5 md:h-4 md:w-4" />
            <span className="hidden xs:inline">Modo TV</span>
            <span className="xs:hidden">TV</span>
          </button>

          {/* ── Filtro de fechas ── */}
          <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-lg md:rounded-xl px-2 md:px-3 py-1.5 md:py-2 shadow-xs">
            <CalendarDays className="h-3 w-3 md:h-3.5 md:w-3.5 text-blue-600 shrink-0" />
            <span className="text-[10px] md:text-[11px] text-slate-600 font-semibold hidden sm:inline">Desde</span>
            <input
              type="date"
              value={dateFrom}
              onChange={e => setDateFrom(e.target.value)}
              className="bg-transparent text-[11px] md:text-xs text-slate-800 font-semibold focus:outline-none w-28 md:w-32 cursor-pointer"
            />
          </div>
          <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-lg md:rounded-xl px-2 md:px-3 py-1.5 md:py-2 shadow-xs">
            <CalendarDays className="h-3 w-3 md:h-3.5 md:w-3.5 text-indigo-600 shrink-0" />
            <span className="text-[10px] md:text-[11px] text-slate-600 font-semibold hidden sm:inline">Hasta</span>
            <input
              type="date"
              value={dateTo}
              onChange={e => setDateTo(e.target.value)}
              className="bg-transparent text-[11px] md:text-xs text-slate-800 font-semibold focus:outline-none w-28 md:w-32 cursor-pointer"
            />
          </div>
          {(dateFrom || dateTo) && (
            <button
              onClick={clearDates}
              className="text-[10px] md:text-[11px] text-rose-600 hover:text-rose-700 border border-rose-200 rounded-lg px-2 md:px-3 py-1.5 md:py-2 bg-rose-50 hover:bg-rose-100 transition-all font-semibold"
            >
              Limpiar
            </button>
          )}
          {/* Active filter badges */}
          {filters.selectedZone !== 'Todas' && (
            <span className="px-2 md:px-2.5 py-1 md:py-1.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-[10px] md:text-[11px] font-bold">
              Zona: {filters.selectedZone}
            </span>
          )}
          {filters.selectedSeller !== 'Todas' && (
            <span className="px-2 md:px-2.5 py-1 md:py-1.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] md:text-[11px] font-bold">
              Vendedor: {filters.selectedSeller}
            </span>
          )}
        </div>
      </div>

      {/* ── Alerta devoluciones si supera umbral ── */}
      {isDevAlert && (
        <div className="flex items-center gap-3 px-4 py-3 rounded-xl border border-rose-300 bg-rose-50 shadow-xs">
          <AlertCircle className="h-5 w-5 text-rose-600 shrink-0" />
          <p className="text-sm text-rose-800 font-semibold">
            ⚠️ Alerta: la tasa de rechazo supera el umbral crítico del 3,5% — actualmente en <strong>{formatPercent(devRate)}</strong>.
          </p>
        </div>
      )}

      {/* ── KPI Cards ── */}
      <div className="grid grid-cols-1 xs:grid-cols-2 lg:grid-cols-4 gap-3 md:gap-5">
        {kpiCards.map((card, idx) => {
          const Icon = card.icon;
          return (
            <GlassCard key={idx} className="overflow-hidden relative">
              <div className="relative flex justify-between items-start">
                <div className="space-y-1">
                  <p className="text-slate-600 text-[9px] md:text-[10px] font-bold uppercase tracking-widest">{card.title}</p>
                  <h3 className="text-xl md:text-2xl font-black text-slate-900 tracking-tight">{card.value}</h3>
                  <p className="text-[9px] md:text-[10px] text-slate-600 font-medium">{card.subtitle}</p>
                </div>
                <div className={`p-2.5 rounded-xl bg-gradient-to-tr ${card.color} ${card.iconColor} shadow-md`}>
                  <Icon className="h-4 w-4 md:h-5 md:w-5" />
                </div>
              </div>
              <div className="relative mt-3 md:mt-4 pt-2 md:pt-3 border-t border-slate-200/80 flex items-center justify-between text-[10px] md:text-xs">
                <span className="text-slate-600 font-medium truncate pr-2">{card.badgeLabel}</span>
                {card.badge !== undefined && (
                  <span className={`flex items-center gap-0.5 font-bold px-2 py-0.5 rounded-full text-[10px] md:text-[11px] shrink-0 border ${
                    card.trend === 'up'    ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
                    card.trend === 'alert' ? 'bg-rose-50 text-rose-700 border-rose-200'      :
                    card.trend === 'down'  ? 'bg-rose-50 text-rose-700 border-rose-200'      :
                                            'bg-slate-100 text-slate-700 border-slate-200'
                  }`}>
                    {card.trend === 'up'    && <ArrowUpRight className="h-2.5 w-2.5 md:h-3 md:w-3" />}
                    {card.trend === 'down'  && <ArrowDownRight className="h-2.5 w-2.5 md:h-3 md:w-3" />}
                    {card.trend === 'alert' && <ArrowUpRight className="h-2.5 w-2.5 md:h-3 md:w-3" />}
                    {formatPercent(card.badge)}
                  </span>
                )}
              </div>
            </GlassCard>
          );
        })}
      </div>

      {/* ── Top Performers ── */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[
          { label: 'Mejor Proveedor',       value: kpis.topProvider, icon: Building,  color: 'text-blue-700',    bg: 'bg-blue-50 border-blue-200'    },
          { label: 'Mejor Vendedor',         value: kpis.topSeller,   icon: UserCheck, color: 'text-emerald-700', bg: 'bg-emerald-50 border-emerald-200' },
          { label: 'Zona Líder en Ventas',   value: `Zona ${kpis.topZone}`, icon: MapPin,    color: 'text-indigo-700',  bg: 'bg-indigo-50 border-indigo-200'  },
        ].map((item, i) => {
          const Icon = item.icon;
          return (
            <GlassCard key={i} hoverable={false} className="flex items-center gap-4 py-3.5">
              <div className={`p-3 rounded-xl border ${item.bg} ${item.color} shrink-0 shadow-xs`}>
                <Icon className="h-4.5 w-4.5" />
              </div>
              <div className="min-w-0">
                <p className="text-slate-600 text-[10px] font-bold uppercase tracking-wider">{item.label}</p>
                <h4 className="text-sm font-extrabold text-slate-900 truncate mt-0.5">{item.value}</h4>
              </div>
            </GlassCard>
          );
        })}
      </div>

      {/* ── Gauge + Tendencia diaria ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <GlassCard hoverable={false} className="col-span-1">
          <div className="flex justify-between items-center mb-1">
            <h3 className="text-sm font-bold text-slate-900">Cumplimiento Global</h3>
            <span className="text-xs text-slate-600 font-semibold">{formatPercent(kpis.compliance)} de la Meta</span>
          </div>
          <BIGaugeChart val={kpis.compliance} />
          {/* Mini stats below gauge */}
          <div className="grid grid-cols-2 gap-3 mt-2 pt-3 border-t border-slate-200">
            <div className="text-center">
              <p className="text-[10px] text-slate-600 uppercase tracking-wide font-bold">Presupuesto</p>
              <p className="text-sm font-extrabold text-slate-900 mt-0.5">{formatShortCurrency(kpis.totalBudget)}</p>
            </div>
            <div className="text-center">
              <p className="text-[10px] text-slate-600 uppercase tracking-wide font-bold">Ventas Netas</p>
              <p className="text-sm font-extrabold text-emerald-700 mt-0.5">{formatShortCurrency(kpis.netSales)}</p>
            </div>
          </div>
        </GlassCard>

        <GlassCard hoverable={false} className="col-span-1 lg:col-span-2">
          <h3 className="text-sm font-bold text-slate-900 mb-3">Tendencia Diaria de Ventas</h3>
          <BILineChart data={filteredData.salesDaily} />
        </GlassCard>
      </div>

      {/* ── Tabla semáforo + Ranking zonas ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Tabla semáforo */}
        <GlassCard hoverable={false}>
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-slate-900">Ventas por Día</h3>
            <div className="flex items-center gap-3 text-[10px] text-slate-600 font-medium">
              <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-emerald-600 inline-block"/>Cumplido</span>
              <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-amber-600 inline-block"/>En riesgo</span>
              <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-rose-600 inline-block"/>Crítico</span>
            </div>
          </div>
          <DailySalesTable salesDaily={filteredData.salesDaily} workDay={workDay} periodoConfig={periodoConfig} periodo={selectedPeriod} />
        </GlassCard>

        {/* Ranking zonas */}
        <GlassCard hoverable={false}>
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-slate-900">Ranking de Zonas</h3>
            <span className="text-[10px] text-slate-600 font-semibold">Ventas vs Presupuesto</span>
          </div>
          <BIZoneRankingChart zones={filteredData.zones} />
        </GlassCard>
      </div>

      {/* ── Contado vs Crédito + Donut proveedores ── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <GlassCard hoverable={false} className="col-span-1 lg:col-span-2">
          <h3 className="text-sm font-bold text-slate-900 mb-3">Composición de Ventas: Contado vs Crédito</h3>
          <BIStackedBarChart data={filteredData.salesDaily} />
        </GlassCard>
        <GlassCard hoverable={false} className="col-span-1">
          <h3 className="text-sm font-bold text-slate-900 mb-3">Participación por Proveedor</h3>
          <BIDonutChart data={filteredData.providers} />
        </GlassCard>
      </div>

      {/* ── Puente financiero + Conceptos devoluciones ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <GlassCard hoverable={false}>
          <h3 className="text-sm font-bold text-slate-900 mb-3">Puente: Ventas Brutas → Netas</h3>
          <BIWaterfallChart sales={kpis.totalSales} returns={kpis.totalReturns} />
        </GlassCard>
        <GlassCard hoverable={false}>
          <h3 className="text-sm font-bold text-slate-900 mb-3">Conceptos de Devoluciones</h3>
          <BIFunnelChart data={filteredData.returnsConcepts} />
        </GlassCard>
      </div>

    </div>
  );
};

export default ExecutiveDashboard;
