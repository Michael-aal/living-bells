import { useEffect, useMemo, useState } from 'react'
import { api } from './api'
import WeeklyPrintSheet from './WeeklyPrintSheet'
import { NUMERICAL_ROWS, SPIRITUAL_ROWS, emptyReport, normalizeReport, reportPayload, money, dateLabel } from './weeklyReportConfig'
import ReportingWeekPicker from './ReportingWeekPicker'

const canEdit = role => role === 'STAFF'
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b)
const lagosToday = (value = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value)
  const map = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
  return `${map.year}-${map.month}-${map.day}`
}

export default function ActivitiesPage({ user, initialDate = null, defaultDate = null, onInitialDateHandled, onChanged }) {
  // An explicit search date takes priority; otherwise use the current reporting
  // date once when the page mounts. Do not let the fallback overwrite a search.
  const base=emptyReport(initialDate || defaultDate || lagosToday()),[reports,setReports]=useState([]),[report,setReport]=useState(base),[saved,setSaved]=useState(base)
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[selectedDate,setSelectedDate]=useState(base.reportDate),[printReport,setPrintReport]=useState(base)
  const editable=canEdit(user.role),dirty=useMemo(()=>!same(reportPayload(report),reportPayload(saved)),[report,saved])
  useEffect(()=>{loadHistory()},[])
  useEffect(()=>{
    if(!initialDate || !reports.length) return
    const existing=reports.find(r=>String(r.reportDate).slice(0,10)===initialDate)
    const n=existing?normalizeReport(existing):emptyReport(initialDate)
    setSelectedDate(initialDate)
    setReport(n)
    setSaved(n)
    onInitialDateHandled?.()
  },[initialDate,reports])
  useEffect(()=>{const handler=e=>{if(dirty)e.preventDefault()};window.addEventListener('beforeunload',handler);return()=>window.removeEventListener('beforeunload',handler)},[dirty])
  async function loadHistory(){
    try{
      setLoading(true)
      setError('')
      const data=await api.weeklyReports()
      const loadedReports=data||[]
      setReports(loadedReports)
      const target=initialDate || selectedDate
      const current=loadedReports.find(r=>String(r.reportDate).slice(0,10)===target)
      if(current){
        const n=normalizeReport(current)
        setReport(n)
        setSaved(n)
      }else if(!initialDate){
        // Never carry the previous saved report into a new/current form.
        const fresh=emptyReport(lagosToday())
        setSelectedDate(fresh.reportDate)
        setReport(fresh)
        setSaved(fresh)
        setPrintReport(fresh)
      }
    }catch(e){
      setError(e.message||'Could not load weekly activity reports')
    }finally{
      setLoading(false)
    }
  }
  function selectDate(date){if(dirty&&!window.confirm('You have unsaved changes. Discard them and open another report?'))return;setSelectedDate(date);const existing=reports.find(r=>String(r.reportDate).slice(0,10)===date);const n=existing?normalizeReport(existing):emptyReport(date);setReport(n);setSaved(n);setPrintReport(n);setNotice(existing?'Saved report loaded.':'New report for this date.')}
  function setNumerical(index,key,value){const number=Math.max(0,Math.trunc(Number(value)||0));setReport(current=>({...current,numerical:current.numerical.map((row,i)=>i===index?{...row,[key]:number,total:key==='adult'?number+row.children+row.visitor:key==='children'?row.adult+number+row.visitor:row.adult+row.children+number}:row)}))}
  function setSpiritual(label,value){setReport(current=>({...current,spiritual:{...current.spiritual,[label]:Math.max(0,Math.trunc(Number(value)||0))}}))}
  async function save(){if(!editable||saving)return;try{setSaving(true);setError('');const savedReport=report.id?await api.updateWeeklyReport(report.id,reportPayload(report)):await api.saveWeeklyReport(reportPayload(report));const savedSnapshot=normalizeReport(savedReport);setReports(current=>[savedReport,...current.filter(r=>String(r.reportDate).slice(0,10)!==report.reportDate)]);setPrintReport(savedSnapshot);const next=new Date(String(report.reportDate).slice(0,10)+'T12:00:00');next.setDate(next.getDate()+7);const nextDate=next.toISOString().slice(0,10);const blank=emptyReport(nextDate);setSelectedDate(nextDate);setReport(blank);setSaved(blank);onChanged?.();setNotice('Weekly report saved. The saved report is ready in the archive and for PDF printing.');setTimeout(()=>setNotice(''),3000)}catch(e){setError(e.message||'Could not save the weekly activities report')}finally{setSaving(false)}}
  async function deleteReport(id) { if(!editable||!id||!window.confirm('Delete this weekly activity report? This cannot be undone.')) return; try { await api.deleteWeeklyReport(id); setReports(current=>current.filter(r=>r.id!==id)); if(report.id===id){const blank=emptyReport(selectedDate);setReport(blank);setSaved(blank);setPrintReport(blank)} onChanged?.();setNotice('Weekly activity report deleted.'); } catch(e){setError(e.message||'Could not delete weekly activity report')} }
  async function createActivityOption() {
    if (!editable) return
    const name = window.prompt('New activity name')
    if (!name?.trim()) return
    try {
      const created = await api.createOption({ kind: 'ACTIVITY', name: name.trim() })
      setReport(current => ({ ...current, numerical: [...current.numerical, { sn: current.numerical.length + 1, service: created.name, adult: 0, children: 0, visitor: 0, total: 0 }] }))
      setSaved(current => ({ ...current, numerical: [...current.numerical, { sn: current.numerical.length + 1, service: created.name, adult: 0, children: 0, visitor: 0, total: 0 }] }))
      setNotice(created.offline ? 'Activity option saved offline and will sync automatically.' : 'Activity option created.')
    } catch (error) { setError(error.message || 'Could not create activity option') }
  }
  function printPdf(){const target=report.id?report:printReport;setPrintReport(target);requestAnimationFrame(()=>window.print())}
  return <div className="weekly-page">
    {loading&&<div className="card full" role="status">Loading weekly report…</div>}
    <section className="card full weekly-editor">
      <div className="card-head"><div><span className="eyebrow">Weekly report • Activities</span><h2>Activities</h2><p className="card-subtitle">Sections A and B of the church Weekly Report Form. {editable?'You can edit this report.':'Read-only access.'}</p></div><div className="record-actions">{dirty&&<span className="save-state unsaved">Unsaved changes</span>}{!dirty&&<span className="save-state saved">Saved</span>}{editable&&<button className="primary" disabled={saving||!dirty} onClick={save}>{saving?'Saving…':'Save report'}</button>}<details className="action-menu"><summary className="secondary">More</summary><div className="action-menu-panel">{editable && <button type="button" onClick={createActivityOption}>Create activity</button>}<button type="button" onClick={printPdf}>Save PDF</button></div></details></div></div>
      {notice&&<div className="toast" role="status">{notice}</div>}{error&&<div className="toast toast-error" role="alert">{error}</div>}
    </section>
    <ReportingWeekPicker date={selectedDate} onDateChange={selectDate} />
    <section className="card full weekly-editor">
      {error&&<div className="form-error weekly-error" role="alert">{error}</div>}
      <label className="report-date">Weekly report date<input aria-label="Weekly report date" type="date" value={report.reportDate} disabled={!editable} onChange={e=>selectDate(e.target.value)}/></label>
      <section className="weekly-section"><div className="weekly-section-title">A. NUMERICAL SECTION (ACTUAL)</div><div className="table-wrap"><table className="weekly-table activities-table"><thead><tr><th>S/N</th><th>Service Type</th><th>Adult</th><th>Children</th><th>Visitor</th><th>Total</th></tr></thead><tbody>
        {report.numerical.map((row,index)=><tr key={row.sn}><td>{index+1}</td><td><b>{row.service || NUMERICAL_ROWS[index] || 'Custom Activity'}</b></td>{['adult','children','visitor'].map(key=><td key={key}><label className="sr-only" htmlFor={'activity-'+index+'-'+key}>{(row.service || NUMERICAL_ROWS[index] || 'Activity')+' '+key}</label><input id={'activity-'+index+'-'+key} type="number" min="0" step="1" inputMode="numeric" placeholder="0" value={Number(row[key]) === 0 ? '' : row[key]} disabled={!editable} onChange={e=>setNumerical(index,key,e.target.value)}/></td>)}<td><b>{row.total}</b></td></tr>)}
      </tbody></table></div></section>
      <section className="weekly-section"><div className="weekly-section-title">B. SPIRITUAL EXPERIENCES (ACTUAL)</div><div className="spiritual-grid">{SPIRITUAL_ROWS.map(label=><label key={label}>{label}<input type="number" min="0" step="1" inputMode="numeric" placeholder="0" value={Number(report.spiritual[label]) === 0 ? '' : report.spiritual[label]} disabled={!editable} onChange={e=>setSpiritual(label,e.target.value)}/></label>)}</div></section>
    </section>
    <History reports={reports} selectedDate={selectedDate} onSelect={selectDate} onDelete={editable ? deleteReport : null}/><WeeklyPrintSheet report={report.id?report:printReport}/>
  </div>
}
function History({reports,selectedDate,onSelect,onDelete}){return <section className="card full"><div className="card-head"><div><span className="eyebrow">Archive</span><h2>Past weekly activity reports</h2></div></div>{reports.length?<div className="table-wrap"><table><thead><tr><th>Date</th><th>Credit</th><th>Expenditure</th><th>Balance</th>{onDelete && <th>Action</th>}</tr></thead><tbody>{reports.map(r=>{const date=String(r.reportDate).slice(0,10);return <tr key={r.id} className={date===selectedDate?'selected-row':''}><td><button className="history-link" onClick={()=>onSelect(date)}>{dateLabel(date)}</button></td><td>{money(r.totalIncome)}</td><td>{money(r.totalExpenditure)}</td><td className={Number(r.balance)>=0?'positive':'negative'}>{Number(r.balance)>=0?'Surplus':'Deficit'} {money(Math.abs(Number(r.balance)))}</td>{onDelete && <td><button type="button" className="danger-button" onClick={()=>onDelete(r.id)}>Delete</button></td>}</tr>})}</tbody></table></div>:<p>No saved weekly activity reports yet.</p>}</section>}
