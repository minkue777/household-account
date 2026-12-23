import { createContext } from 'react';

export const DeviceAccessContext = createContext<'checking' | 'missing' | 'checked'>('checked');
