'use client';

import { createContext, useContext } from 'react';

export type DesignTheme = 'cockpit' | 'enterprise' | 'industrial';

export interface DesignThemeContextType {
  theme: DesignTheme;
  isCockpit: boolean;
  isEnterprise: boolean;
  isIndustrial: boolean;
  setTheme: (theme: DesignTheme) => void;
}

export const DesignThemeContext = createContext<DesignThemeContextType>({
  theme: 'industrial',
  isCockpit: false,
  isEnterprise: false,
  isIndustrial: true,
  setTheme: () => {},
});

export const useDesignTheme = () => useContext(DesignThemeContext);
