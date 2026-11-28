"use client"

import { useEffect, useState } from "react"
import { FormSheet } from "../ui/FormSheet"
import { api } from "../../lib/api"
import { money } from "../../lib/format"

// Deleting a house (admins): first what goes with it. With money records (loans, draws, costs, payments) the address
// must be typed; most houses should move to Exit or Complete instead, which keeps everything.
export function DeletePropertySheet({ id, onClose, onDeleted }) {
  const [check, setCheck] = useState(null)
  const [typed, setTyped] = useState("")
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  useEffect(() => {
    api(`/properties/${id}/delete-check`).then(setCheck).catch((err) => setError(err.message))
  }, [id])
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
  const lines = check ? [
    check.loans && plural(check.loans, "loan", "loans"),
    check.draws && plural(check.draws, "draw", "draws"),
    check.costs && `${plural(check.costs, "posted cost", "posted costs")} (${money(check.costTotal)})`,
    check.requests && plural(check.requests, "expense request", "expense requests"),
    check.bills && plural(check.bills, "payment", "payments"),
    check.tasks && plural(check.tasks, "task", "tasks"),
    check.documents && plural(check.documents, "file or photo", "files and photos"),
  ].filter(Boolean) : []
  const ready = check && (!check.money || typed.trim())

  async function submit(event) {
    event.preventDefault()
    setPending(true)
    setError("")
    try {
      await api(`/properties/${id}`, { method: "DELETE", body: { confirm: typed } })
      onDeleted()
    } catch (err) {
      setError(err.message)
      setPending(false)
    }
  }

  return (
    <FormSheet
      eyebrow="Delete property"
      title={check ? `Delete ${check.address}?` : "Delete this property?"}
      hint="This can't be undone. To take a house off the active lists but keep its history, change its stage to Exit or Complete instead."
      onClose={onClose}
      onSubmit={submit}
      submitLabel="Delete for good"
      submitClassName="danger"
      pending={pending}
      pendingLabel="Deleting…"
      error={error}
      disabled={!ready}
    >
      {!check && !error && <p className="muted">Checking what's filed on it…</p>}
      {check && (
        <>
          <p>{lines.length ? "These are deleted with it:" : "Nothing else is filed on it."}</p>
          {lines.length > 0 && <ul className="delete-list">{lines.map((line) => <li key={line}>{line}</li>)}</ul>}
          <p className="muted">The team's activity log keeps its history.</p>
          {check.money && (
            <label className="field wide">
              <span>Type the address to confirm: <b>{check.address}</b></span>
              <input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" autoFocus />
            </label>
          )}
        </>
      )}
    </FormSheet>
  )
}
