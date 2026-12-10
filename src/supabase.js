import { createClient } from '@supabase/supabase-js'

// Clave publicable: es pública por diseño (la seguridad la dan RLS y las funciones)
const url = import.meta.env.VITE_SUPABASE_URL || 'https://chlqvftksblznnnnexit.supabase.co'
const key = import.meta.env.VITE_SUPABASE_KEY || 'sb_publishable_oIF-UPDU_GVkSluciDJTIA_ayEp7aMb'

export const supabase = createClient(url, key)
