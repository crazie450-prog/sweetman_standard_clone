'use client'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { cn } from '@/lib/utils/cn'
import type { SelectOption } from './Field'

interface ComboboxProps {
  id: string
  value: string
  options: SelectOption[]
  placeholder?: string
  disabled?: boolean
  required?: boolean
  invalid?: boolean
  className: string
  onPick: (value: string) => void
  onSearch?: (query: string) => void
}

type Group = { name: string | undefined; options: { option: SelectOption; index: number }[] }

const matches = (option: SelectOption, query: string) =>
  [option.label, option.group ?? ''].some((text) => text.toLowerCase().includes(query))

const GAP = 4
const EDGE = 8
const TALLEST = 288
const ROOMY = 160
const NARROWEST = 224

function grouped(options: SelectOption[]): Group[] {
  const groups: Group[] = []
  options.forEach((option, index) => {
    const last = groups[groups.length - 1]
    if (last && last.name === option.group) last.options.push({ option, index })
    else groups.push({ name: option.group, options: [{ option, index }] })
  })
  return groups
}

export function Combobox({
  id,
  value,
  options,
  placeholder,
  disabled,
  required,
  invalid,
  className,
  onPick,
  onSearch,
}: ComboboxProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)
  const fieldRef = useRef<HTMLInputElement>(null)

  const listId = `${id}-choices`
  const optionId = (index: number) => `${id}-option-${index}`

  const blank = options.find((o) => o.value === '')
  const offered = useMemo(
    () =>
      placeholder && !blank && !required
        ? [{ value: '', label: placeholder }, ...options]
        : options,
    [options, placeholder, blank, required]
  )
  const wanted = query.trim().toLowerCase()
  const shown = useMemo(
    () => (wanted ? offered.filter((o) => matches(o, wanted)) : offered),
    [offered, wanted]
  )
  const chosen = value === '' ? undefined : options.find((o) => o.value === value)

  const openList = () => {
    if (disabled) return
    setQuery('')
    setActive(
      Math.max(
        0,
        offered.findIndex((o) => o.value === value)
      )
    )
    setOpen(true)
  }

  const closeList = () => {
    setOpen(false)
    setQuery('')
  }

  const pick = (option: SelectOption) => {
    closeList()
    onPick(option.value)
  }

  const place = useCallback(() => {
    const list = listRef.current
    const field = fieldRef.current
    if (!list || !field) return
    const box = field.getBoundingClientRect()
    const { clientWidth: wide, clientHeight: height } = document.documentElement
    if (box.bottom < 0 || box.top > height) {
      setOpen(false)
      setQuery('')
      return
    }
    const below = height - box.bottom - GAP - EDGE
    const above = box.top - GAP - EDGE
    const tallest = Math.min(TALLEST, height / 2)
    const up = below < Math.min(tallest, ROOMY) && above > below
    const width = Math.min(Math.max(box.width, NARROWEST), wide - EDGE * 2)
    list.style.left = `${Math.max(EDGE, Math.min(box.left, wide - width - EDGE))}px`
    list.style.width = `${width}px`
    list.style.maxHeight = `${Math.max(0, Math.min(tallest, up ? above : below))}px`
    list.style.top = up ? 'auto' : `${box.bottom + GAP}px`
    list.style.bottom = up ? `${height - box.top + GAP}px` : 'auto'
  }, [])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!open || !list) return
    fieldRef.current?.scrollIntoView({ block: 'nearest' })
    place()
    if (typeof list.showPopover === 'function' && !list.matches(':popover-open')) list.showPopover()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, place])

  useEffect(() => {
    if (open)
      document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [id, open, active, shown])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) openList()
      else setActive((a) => Math.min(shown.length - 1, a + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (open) setActive((a) => Math.max(0, a - 1))
    } else if (e.key === 'Enter' && open) {
      e.preventDefault()
      const option = shown[active]
      if (option) pick(option)
    } else if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      closeList()
    }
  }

  const listed = open && active < shown.length ? optionId(active) : undefined

  return (
    <div className="relative">
      <input
        ref={fieldRef}
        id={id}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={listed}
        aria-invalid={invalid || undefined}
        aria-required={required || undefined}
        autoComplete="off"
        disabled={disabled}
        placeholder={open && chosen ? chosen.label : (blank?.label ?? placeholder ?? '')}
        value={open ? query : (chosen?.label ?? '')}
        className={cn(className, 'pr-9 text-ellipsis')}
        onClick={() => {
          if (!open) openList()
        }}
        onChange={(e) => {
          setQuery(e.target.value)
          setActive(0)
          setOpen(true)
          onSearch?.(e.target.value)
        }}
        onKeyDown={onKeyDown}
        onBlur={closeList}
      />
      <svg
        viewBox="0 0 20 20"
        fill="currentColor"
        className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-text-muted"
        aria-hidden
      >
        <path
          fillRule="evenodd"
          d="M5.22 7.47a.75.75 0 011.06 0L10 11.19l3.72-3.72a.75.75 0 111.06 1.06l-4.25 4.25a.75.75 0 01-1.06 0L5.22 8.53a.75.75 0 010-1.06z"
          clipRule="evenodd"
        />
      </svg>
      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          popover="manual"
          className={cn(
            'fixed inset-auto m-0 overflow-y-auto rounded-lg border border-border bg-surface p-0 py-1 text-text shadow-lg',
            shown.length === 0 && 'pointer-events-none'
          )}
        >
          {shown.length === 0 ? (
            <li
              role="option"
              aria-disabled="true"
              aria-selected="false"
              className="flex min-h-11 items-center px-3 py-2 text-sm text-text-muted"
            >
              No match
            </li>
          ) : (
            grouped(shown).map((group, g) => {
              const rows = group.options.map(({ option, index }) => {
                const selected = option.value === value && (value !== '' || !!blank)
                return (
                  <li
                    key={`${option.value}-${index}`}
                    id={optionId(index)}
                    role="option"
                    aria-selected={selected}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-sm break-words text-text',
                      index === active && 'bg-primary-50 dark:bg-primary-900/30',
                      selected && 'font-semibold'
                    )}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => index !== active && setActive(index)}
                    onClick={() => pick(option)}
                  >
                    <span className="min-w-0 flex-1">{option.label}</span>
                    {selected && (
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="size-4 shrink-0 text-primary-600"
                        aria-hidden
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </li>
                )
              })
              if (!group.name) return rows
              return (
                <li key={`${group.name}-${g}`} role="group" aria-label={group.name}>
                  <div
                    aria-hidden
                    className="px-3 pt-2 pb-1 text-[12px] font-semibold tracking-wide text-text-muted uppercase"
                  >
                    {group.name}
                  </div>
                  <ul role="presentation">{rows}</ul>
                </li>
              )
            })
          )}
        </ul>
      )}
    </div>
  )
}
