// SPDX-License-Identifier: AGPL-3.0-only
import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import { WorkbenchApp } from './WorkbenchApp';

const root = createRoot(document.getElementById('root')!);
root.render(
	<React.StrictMode>
		<WorkbenchApp />
	</React.StrictMode>,
);
