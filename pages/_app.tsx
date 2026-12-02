import '../src/styles/globals.css'
import type { AppProps } from 'next/app'
import Head from 'next/head'
import { useEffect } from 'react'

export default function App({ Component, pageProps }: AppProps) {
  useEffect(() => {
    // Prevent third-party Chrome extension script crashes from hijacking Next.js error overlay
    const onError = (e: ErrorEvent) => {
      const src = e.filename || e.error?.stack || ''
      if (src.includes('chrome-extension://') || src.includes('moz-extension://')) {
        e.stopImmediatePropagation()
        e.preventDefault()
      }
    }
    const onRejection = (e: PromiseRejectionEvent) => {
      const stack = String(e.reason?.stack || e.reason || '')
      if (stack.includes('chrome-extension://') || stack.includes('moz-extension://')) {
        e.stopImmediatePropagation()
        e.preventDefault()
      }
    }
    window.addEventListener('error', onError, true)
    window.addEventListener('unhandledrejection', onRejection, true)
    return () => {
      window.removeEventListener('error', onError, true)
      window.removeEventListener('unhandledrejection', onRejection, true)
    }
  }, [])

  return (
    <>
      <Head>
        <title>Scout Dashboard</title>
      </Head>
      <Component {...pageProps} />
    </>
  )
}