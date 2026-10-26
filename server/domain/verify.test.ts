import { describe, expect, test } from 'bun:test'
import { fold, normalize } from './normalize'
import { anchor, locateAll, verify } from './verify'

function sliceOf(text: string, surface: string) {
  const r = verify(surface, text)
  return r.ok ? text.slice(r.start, r.end) : null
}

describe('normalize', () => {
  test('keeps a normalized→original map of the same length', () => {
    const n = normalize('  Él  dijo:\n«Sí»  ')
    expect(n.text).toBe('el dijo: "si"')
    expect(n.starts.length).toBe(n.text.length)
    expect(n.ends.length).toBe(n.text.length)
  })

  test('ñ and diéresis fold to their base letter', () => {
    expect(fold('Señor pingüino')).toBe('senor pinguino')
  })

  test('NFKC compatibility forms', () => {
    expect(fold('ﬁn')).toBe('fin')
  })

  test('decomposed input folds the same as composed', () => {
    expect(fold('Golfín')).toBe(fold('Golfín'))
  })
})

describe('verify', () => {
  test('exact match returns original offsets', () => {
    const text = 'Era un hombre de mediana edad.'
    expect(verify('hombre', text)).toEqual({ ok: true, start: 7, end: 13 })
  })

  test('invented surface is rejected', () => {
    expect(verify('Marcos', 'Teodoro Golfín llegó.')).toEqual({ ok: false })
  })

  test('curly quotes vs straight quotes', () => {
    const text = 'Le llamaban “el doctor” en el pueblo.'
    expect(sliceOf(text, '"el doctor"')).toBe('“el doctor”')
  })

  test('raya de diálogo vs guion', () => {
    const text = '—No puedo equivocarme—murmuró—. Me dijeron'
    expect(sliceOf(text, '-No puedo equivocarme-murmuro')).toBe(
      '—No puedo equivocarme—murmuró',
    )
  })

  test('guion de corte a fin de línea', () => {
    const text = 'el discreto caba-\nllero se sentó'
    expect(sliceOf(text, 'caballero se sentó')).toBe('caba-\nllero se sentó')
  })

  test('soft hyphen inside a word', () => {
    const text = 'la Mari­anela cantaba'
    expect(sliceOf(text, 'Marianela')).toBe('Mari­anela')
  })

  test('ñ and diéresis in the surface', () => {
    const text = 'Allí estaba el SEÑOR de la vergüenza.'
    expect(sliceOf(text, 'señor de la verguenza')).toBe('SEÑOR de la vergüenza')
  })

  test('multiple spaces and newlines', () => {
    const text = 'el hombre   del\n\n abrigo gris'
    expect(sliceOf(text, 'el hombre del abrigo gris')).toBe(text)
  })

  test('capital at sentence start', () => {
    const text = 'Teodoro miró. el viajero siguió.'
    expect(sliceOf(text, 'El viajero')).toBe('el viajero')
  })

  test('same name, different casing in two chapters', () => {
    const ch1 = 'Llegó GOLFÍN de noche.'
    const ch2 = 'Golfín no dijo nada.'
    expect(sliceOf(ch1, 'Golfín')).toBe('GOLFÍN')
    expect(sliceOf(ch2, 'GOLFIN')).toBe('Golfín')
  })

  test('whole words only: Nela is not inside Marianela', () => {
    expect(verify('Nela', 'Marianela cantaba.')).toEqual({ ok: false })
    expect(sliceOf('Marianela, la Nela, cantaba.', 'Nela')).toBe('Nela')
  })

  test('within restricts the search window', () => {
    const text = 'Pablo habló. Luego Pablo calló.'
    const r = verify('Pablo', text, { start: 5, end: text.length })
    expect(r).toEqual({ ok: true, start: 19, end: 24 })
  })

  test('locateAll lists every occurrence', () => {
    const text = 'Choto, Choto, ven aquí.'
    expect(locateAll('choto', text)).toEqual([
      { start: 0, end: 5 },
      { start: 7, end: 12 },
    ])
  })

  test('empty surface never verifies', () => {
    expect(verify('  ', 'texto')).toEqual({ ok: false })
  })
})

describe('anchor', () => {
  const text = 'Pablo llegó tarde. Después Pablo pagó la cuenta sin decir nada.'

  test('surface is anchored inside its quote, not at first occurrence', () => {
    const r = anchor('Pablo', 'Pablo pagó la cuenta', text)
    expect(r.surface).toEqual({ start: 27, end: 32 })
    expect(r.quote?.start).toBe(27)
  })

  test('invented quote returns null quote', () => {
    const r = anchor('Pablo', 'Pablo robó un caballo', text)
    expect(r.quote).toBeNull()
    expect(r.surface).toEqual({ start: 0, end: 5 })
  })
})
