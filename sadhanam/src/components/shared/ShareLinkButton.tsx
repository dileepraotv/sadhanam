'use client'

/**
 * ShareLinkButton — one-click "Copy Link" (or native share sheet on mobile)
 * for a public-facing URL, without first opening the "Public View" tab.
 *
 * - If the Web Share API is available (mostly mobile browsers), opens the
 *   native share sheet so the admin can send the link via WhatsApp/SMS/etc.
 *   directly.
 * - Otherwise, copies the absolute URL to the clipboard and shows a toast.
 *
 * `path` is a relative path (e.g. `/championships/{cid}/events/{eid}`); the
 * absolute URL is built client-side from `window.location.origin` so this
 * works correctly across preview/production domains without needing an
 * env var for the site's base URL.
 */

import { useState } from 'react'
import { Share2, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

interface Props {
  path:        string   // relative path, e.g. `/championships/cid/events/eid`
  label?:      string   // button label — default "Copy Link"
  shareTitle?: string   // title passed to navigator.share, if used
  size?:       'sm' | 'default'
  className?:  string
}

export function ShareLinkButton({ path, label = 'Copy Link', shareTitle, size = 'sm', className }: Props) {
  const [copied, setCopied] = useState(false)

  const handleClick = async () => {
    const url = `${window.location.origin}${path}`

    // Prefer the native share sheet when available (mobile) — lets the
    // admin send straight to WhatsApp/SMS/etc. without an extra paste step.
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({ title: shareTitle, url })
        return
      } catch {
        // User cancelled the share sheet, or the browser rejected it —
        // fall through to clipboard copy as a safe fallback.
      }
    }

    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      toast({ title: 'Link copied!', description: 'Paste it anywhere to share this page.' })
      setTimeout(() => setCopied(false), 1800)
    } catch {
      toast({ title: 'Could not copy link', description: url, variant: 'destructive' })
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      onClick={handleClick}
      className={cn('flex items-center gap-1.5', className)}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Share2 className="h-3.5 w-3.5" />}
      {copied ? 'Copied!' : label}
    </Button>
  )
}
