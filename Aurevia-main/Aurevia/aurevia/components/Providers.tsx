'use client';

import {useState, type ReactNode} from 'react';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {SessionProvider} from 'next-auth/react';
import type {Session} from 'next-auth';
import {usePathname} from 'next/navigation';
import {LocaleProvider} from '@/lib/i18n-context';
import {normalizeLocale,type Locale} from '@/lib/i18n';
import FloatingSupportChat from '@/components/FloatingSupportChat';
import PolicyConsentGate from '@/components/PolicyConsentGate';
import PwaInstallPrompt from '@/components/PwaInstallPrompt';
import {ThemeProvider} from '@/lib/theme-context';
import type {Theme} from '@/lib/theme';
import {DisplayCurrencyProvider} from '@/lib/display-currency-context';
import type {DisplayCurrency,DisplayCurrencyMode} from '@/lib/display-currency';
import WorkspaceContinuity from '@/components/WorkspaceContinuity';
import NetworkStatus from '@/components/NetworkStatus';
import WorkspacePreferenceSync from '@/components/WorkspacePreferenceSync';

export default function Providers({children,initialLocale,initialTheme,initialUserId,initialSession,initialDisplayCurrency,initialDisplayCurrencyMode,initialCountry}:{children:ReactNode;initialLocale:Locale;initialTheme:Theme;initialUserId:string|null;initialSession:Session|null|undefined;initialDisplayCurrency:DisplayCurrency;initialDisplayCurrencyMode:DisplayCurrencyMode;initialCountry:string|null}){
  const pathname=usePathname();
  const isAuthenticationPage=['/login','/register','/admin/login','/forgot-password','/reset-password'].includes(pathname);
  const [queryClient]=useState(()=>new QueryClient({
    defaultOptions:{queries:{retry:false,staleTime:5_000,gcTime:5*60_000,refetchOnWindowFocus:true,refetchOnReconnect:true}},
  }));

  return <SessionProvider session={initialSession}>
    <WorkspaceContinuity/>
    <NetworkStatus/>
    <QueryClientProvider client={queryClient}>
      <PolicyConsentGate initialUserId={initialUserId}>
        <DisplayCurrencyProvider initialCurrency={initialDisplayCurrency} initialMode={initialDisplayCurrencyMode} initialCountry={initialCountry} initialUserId={initialUserId}>
          <ThemeProvider initialTheme={initialTheme}>
            <LocaleProvider initialLocale={normalizeLocale(initialLocale)}>
              {children}
              <WorkspacePreferenceSync/>
              <PwaInstallPrompt showInstallPrompt={!isAuthenticationPage}/>
              {!pathname.startsWith('/admin')&&<FloatingSupportChat/>}
            </LocaleProvider>
          </ThemeProvider>
        </DisplayCurrencyProvider>
      </PolicyConsentGate>
    </QueryClientProvider>
  </SessionProvider>;
}