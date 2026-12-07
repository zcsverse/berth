"use client"

import { useMemo, useState } from "react"
import type { OfficeReadItem } from "@/lib/api"
import { cn } from "@/lib/utils"
import {
  colIndexToLetters,
  parseXlsxCellPath,
  type PendingOfficeEdit,
} from "./office-utils"

export interface XlsxViewerProps {
  sheetName: string
  items: OfficeReadItem[]
  selectedPath: string | null
  pendingEdits: ReadonlyMap<string, PendingOfficeEdit>
  onSelectPath: (path: string | null, excerpt: string) => void
  onEditCell: (path: string, rawValue: string) => void
}

const MAX_RENDER_ROWS = 200
const MAX_RENDER_COLS = 50

/** Excel (`.xlsx`) 轻量表格视图（0 额外前端依赖，支持 Sheet 切换、单元格点选引用与原地改值）。 */
export function XlsxViewer({
  sheetName,
  items,
  selectedPath,
  pendingEdits,
  onSelectPath,
  onEditCell,
}: XlsxViewerProps) {
  const [editingPath, setEditingPath] = useState<string | null>(null)

  const { cellMap, rowCount, colCount } = useMemo(() => {
    const map = new Map<string, string>()
    let maxRow = 1
    let maxCol = 1
    for (const item of items) {
      const parsed = parseXlsxCellPath(item.path)
      if (!parsed || parsed.sheet !== sheetName) continue
      map.set(`${parsed.row}:${parsed.col}`, item.text)
      if (parsed.row > maxRow) maxRow = parsed.row
      if (parsed.col > maxCol) maxCol = parsed.col
    }
    return {
      cellMap: map,
      rowCount: Math.min(MAX_RENDER_ROWS, Math.max(12, maxRow + 2)),
      colCount: Math.min(MAX_RENDER_COLS, Math.max(6, maxCol + 2)),
    }
  }, [items, sheetName])

  const cols = useMemo(
    () => Array.from({ length: colCount }, (_, i) => i + 1),
    [colCount]
  )
  const rows = useMemo(
    () => Array.from({ length: rowCount }, (_, i) => i + 1),
    [rowCount]
  )

  return (
    <div className="h-full min-h-0 w-full overflow-auto bg-background">
      <table className="w-max min-w-full border-collapse text-xs">
        <thead className="sticky top-0 z-10 bg-muted">
          <tr>
            <th className="sticky left-0 z-20 w-10 border-b border-r border-border bg-muted px-2 py-1.5 text-center font-normal text-muted-foreground" />
            {cols.map((col) => (
              <th
                key={col}
                className="min-w-28 border-b border-r border-border px-2 py-1.5 text-center font-medium text-muted-foreground"
              >
                {colIndexToLetters(col)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row} className="hover:bg-muted/30">
              <td className="sticky left-0 z-10 border-b border-r border-border bg-muted/60 px-2 py-1 text-center tabular-nums text-muted-foreground">
                {row}
              </td>
              {cols.map((col) => {
                const cellRef = `${colIndexToLetters(col)}${row}`
                const path = `/sheet[${sheetName}]/cell[${cellRef}]`
                const pending = pendingEdits.get(path)
                const baseVal = cellMap.get(`${row}:${col}`) ?? ""
                const value =
                  pending?.text !== undefined
                    ? pending.text
                    : pending?.cellValue !== undefined
                      ? String(pending.cellValue)
                      : baseVal
                const isSelected = selectedPath === path
                const isEditing = editingPath === path

                return (
                  <td
                    key={cellRef}
                    data-path={path}
                    data-office-selected={isSelected ? "true" : undefined}
                    onClick={() => {
                      onSelectPath(path, value || cellRef)
                    }}
                    onDoubleClick={() => {
                      onSelectPath(path, value || cellRef)
                      setEditingPath(path)
                    }}
                    className={cn(
                      "max-w-72 cursor-cell border-b border-r border-border px-2 py-1 align-middle text-foreground",
                      isSelected &&
                        "bg-primary/8 outline-2 -outline-offset-2 outline-primary"
                    )}
                  >
                    {isEditing ? (
                      <input
                        autoFocus
                        type="text"
                        value={value}
                        onChange={(e) => onEditCell(path, e.target.value)}
                        onBlur={() => setEditingPath(null)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape") {
                            e.preventDefault()
                            setEditingPath(null)
                          }
                        }}
                        className="w-full bg-transparent text-xs text-foreground outline-none"
                      />
                    ) : (
                      <div className="min-h-4 truncate">{value}</div>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
